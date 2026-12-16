const express = require('express');
const pool = require('../database/db');
const { authenticateToken, optionalAuth } = require('../middleware/auth');
const {
  canManageTournament,
  canToggleSharing,
  requireTournamentManager
} = require('../middleware/tournamentAccess');
const { rebalanceUnplayedMatches } = require('../utils/rosterRebalance');
const { fetchStandings, calculatePayouts } = require('../utils/standings');
const {
  generateTeams,
  generateAllRounds,
  balancePlayerMatches,
  calculateMatchBalance,
  calculateOptimalStructure,
  resolveByePins
} = require('../utils/teamGenerator');

const router = express.Router();

// Route params reach the database as integers. Without this a request for
// /api/tournaments/abc got as far as Postgres, which raised a type error the
// handler could only report as a 500.
const requireNumericParam = (name, label) => (req, res, next, value) => {
  if (!/^[0-9]+$/.test(value)) {
    return res.status(400).json({ message: `Invalid ${label}` });
  }
  next();
};

router.param('id', requireNumericParam('id', 'tournament id'));
router.param('playerId', requireNumericParam('playerId', 'player id'));
router.param('matchId', requireNumericParam('matchId', 'match id'));

// Entry fee and director cost are the director's business, not the players'.
// Stripped from every anonymous response so the numbers are absent from the
// payload itself, not merely hidden by the UI.
function withoutFinancials(tournament) {
  const { entry_fee, director_cost, ...rest } = tournament;
  return rest;
}

// A chosen bye round is the director's planning note, not something players
// need, so it is left out of responses for anyone who can't manage the event.
function withoutByePreference(player) {
  const { preferred_bye_round, ...rest } = player;
  return rest;
}

// Chosen bye rounds arrive as null/'' (automatic) or a round number. The upper
// bound is only a sanity limit: whether the round exists is decided at start,
// when the real round count is known.
const MAX_BYE_ROUND = 20;
function parseByeRound(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === 'auto') return { value: null };
  const round = Number(raw);
  if (!Number.isInteger(round) || round < 1 || round > MAX_BYE_ROUND) {
    return { error: `Bye round must be automatic or a round number from 1 to ${MAX_BYE_ROUND}` };
  }
  return { value: round };
}

// byePins from the start/regenerate dialogs: { [playerId]: round | null }.
// Checked against the roster before any transaction opens.
function parseByePins(raw, players) {
  if (raw === undefined || raw === null) return { pins: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'byePins must be an object of player id to round' };

  const pins = new Map();
  for (const [key, value] of Object.entries(raw)) {
    const playerId = Number(key);
    if (!players.some(p => p.id === playerId)) {
      return { error: 'A bye round was given for a player not on this tournament\'s roster' };
    }
    const parsed = parseByeRound(value);
    if (parsed.error) return { error: parsed.error };
    pins.set(playerId, parsed.value);
  }
  return { pins };
}

// Save the dialog's bye rounds and apply them to the in-memory roster the
// generator is about to use.
async function applyByePins(client, tournamentId, players, pins) {
  if (!pins) return;
  for (const [playerId, round] of pins) {
    await client.query(
      'UPDATE players SET preferred_bye_round = $1 WHERE id = $2 AND tournament_id = $3',
      [round, playerId, tournamentId]
    );
    const player = players.find(p => p.id === playerId);
    if (player) player.preferred_bye_round = round;
  }
}

// Run fn with the generator's console chatter suppressed. The structure search
// logs every option it tries, which is fine for a start but noise for a preview
// the setup screen asks for every time the roster changes.
function quietly(fn) {
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

// Get all tournaments (public - shows active tournaments)
router.get('/', optionalAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, date, location, status, created_by, allow_shared_management
      FROM tournaments 
      WHERE status IN ('in_progress', 'setup')
      ORDER BY date DESC, created_at DESC
    `);

    // created_by and the sharing flag are only fetched to work out can_manage;
    // this listing is public, so they are dropped rather than handed to every
    // player who opens the tournament list.
    res.json(result.rows.map(({ created_by, allow_shared_management, ...tournament }) => ({
      ...tournament,
      can_manage: canManageTournament({ created_by, allow_shared_management }, req.user)
    })));
  } catch (error) {
    console.error('Error fetching tournaments:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get historical tournaments (authenticated users only)
router.get('/history', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT t.*, u.username as created_by_username
      FROM tournaments t
      LEFT JOIN users u ON t.created_by = u.id
      ORDER BY t.date DESC, t.created_at DESC
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching tournament history:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Update tournament (authenticated users only)
router.put('/:id', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name, date, location, courtsAvailable = 3, minPlayersPerTeam = 5,
      matchesPerPlayer = 4, entryFee = 0, directorCost = 0,
      allowSevenPlayerTeams = false, allowSharedManagement
    } = req.body;

    if (!name || !date || !location) {
      return res.status(400).json({ message: 'Name, date, and location are required' });
    }

    // requireTournamentManager already loaded the row and confirmed access
    if (req.tournament.status !== 'setup') {
      return res.status(400).json({ message: 'Can only edit tournaments in setup phase' });
    }

    // A co-manager can edit everything about a shared tournament except who is
    // allowed to manage it, so their submitted value is ignored in favour of
    // what the owner set. The form disables the checkbox for them too; this is
    // the half that a hand-made request cannot get around.
    const sharedManagement = canToggleSharing(req.tournament, req.user)
      ? allowSharedManagement === true
      : req.tournament.allow_shared_management;

    const result = await pool.query(`
      UPDATE tournaments
      SET name = $1, date = $2, location = $3, courts_available = $4,
          min_players_per_team = $5, matches_per_player = $6, entry_fee = $7,
          director_cost = $8, allow_seven_player_teams = $9,
          allow_shared_management = $10
      WHERE id = $11
      RETURNING *
    `, [name, date, location, courtsAvailable, minPlayersPerTeam, matchesPerPlayer,
        entryFee, directorCost, allowSevenPlayerTeams, sharedManagement, id]);
    
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating tournament:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Create new tournament (authenticated users only)
router.post('/', authenticateToken, async (req, res) => {
  const {
    name, date, location, courtsAvailable = 3, minPlayersPerTeam = 5,
    matchesPerPlayer = 4, entryFee = 0, directorCost = 0,
    allowSevenPlayerTeams = false, allowSharedManagement = false
  } = req.body;

  // Checked before a connection is taken. This used to return from inside the
  // transaction without rolling back, so the client went back to the pool with
  // the transaction still open.
  if (!name || !date || !location) {
    return res.status(400).json({ message: 'Name, date, and location are required' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await client.query(`
      INSERT INTO tournaments (
        name, date, location, courts_available, min_players_per_team,
        matches_per_player, entry_fee, director_cost, allow_seven_player_teams,
        allow_shared_management, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [name, date, location, courtsAvailable, minPlayersPerTeam, matchesPerPlayer,
        entryFee, directorCost, allowSevenPlayerTeams,
        allowSharedManagement === true, req.user.id]);
    
    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error creating tournament:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    client.release();
  }
});

// Get tournament results with payouts (for completed tournaments) - FIXED VERSION
router.get('/:id/results', optionalAuth, async (req, res) => {
  try {
    const { id } = req.params;
    console.log('Getting results for tournament ID:', id);
    
    // Get tournament details
    const tournamentResult = await pool.query('SELECT * FROM tournaments WHERE id = $1', [id]);
    if (tournamentResult.rows.length === 0) {
      console.log('Tournament not found:', id);
      return res.status(404).json({ message: 'Tournament not found' });
    }
    
    const tournament = tournamentResult.rows[0];
    console.log('Tournament status:', tournament.status);
    
    if (tournament.status !== 'completed') {
      console.log('Tournament not completed, status:', tournament.status);
      return res.status(400).json({ message: 'Tournament is not completed yet' });
    }
    
    const standings = await fetchStandings(pool, id);

    const { payouts, totalPool, hasPayouts } = calculatePayouts({
      playerCount: standings.length,
      entryFee: tournament.entry_fee,
      directorCost: tournament.director_cost
    });

    // Standings are public; the money is not
    const results = {
      tournament: req.user ? tournament : withoutFinancials(tournament),
      standings
    };

    if (req.user) {
      results.payouts = payouts;
      results.totalPool = totalPool;
      results.hasPayouts = hasPayouts;
    }

    res.json(results);
  } catch (error) {
    console.error('Error fetching tournament results:', error);
    res.status(500).json({ message: 'Server error: ' + error.message });
  }
});

// Get tournament details (updated to include bye teams)
router.get('/:id', optionalAuth, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get tournament info
    const tournamentResult = await pool.query('SELECT * FROM tournaments WHERE id = $1', [id]);
    if (tournamentResult.rows.length === 0) {
      return res.status(404).json({ message: 'Tournament not found' });
    }
    
    const tournament = tournamentResult.rows[0];
    
    // Get players
    const playersResult = await pool.query(`
      SELECT * FROM players WHERE tournament_id = $1 ORDER BY name
    `, [id]);
    
    // Get rounds with teams (including bye teams) and matches
    const roundsResult = await pool.query(`
      SELECT r.*, 
        json_agg(
          json_build_object(
            'id', t.id,
            'team_number', t.team_number,
            'court', t.court,
            'is_bye_team', t.is_bye_team,
            'players', (
              SELECT json_agg(
                json_build_object(
                  'id', p.id,
                  'name', p.name,
                  'gender', p.gender,
                  'skill_level', p.skill_level,
                  'is_setter', p.is_setter,
                  'is_withdrawn', p.is_withdrawn
                )
                ORDER BY tp.id
              )
              FROM team_players tp
              JOIN players p ON tp.player_id = p.id
              WHERE tp.team_id = t.id
            )
          )
          ORDER BY 
            CASE WHEN t.is_bye_team THEN 1 ELSE 0 END,
            t.team_number
        ) as teams
      FROM rounds r
      LEFT JOIN teams t ON r.id = t.round_id
      WHERE r.tournament_id = $1
      GROUP BY r.id
      ORDER BY r.round_number
    `, [id]);
    
    // Get matches
    const matchesResult = await pool.query(`
      SELECT m.*, r.round_number
      FROM matches m
      JOIN rounds r ON m.round_id = r.id
      WHERE r.tournament_id = $1
      ORDER BY r.round_number, m.court
    `, [id]);
    
    // Attach per-match balance metrics. These are derived from the stored
    // rosters using the same rating functions the generator optimizes with,
    // so what the UI shows always matches what the algorithm was aiming for.
    const playersByTeamId = new Map();
    roundsResult.rows.forEach(round => {
      (round.teams || []).forEach(team => {
        if (team && team.id) playersByTeamId.set(team.id, team.players || []);
      });
    });

    const matches = matchesResult.rows.map(match => {
      const team1Players = playersByTeamId.get(match.team1_id);
      const team2Players = playersByTeamId.get(match.team2_id);

      if (!team1Players?.length || !team2Players?.length) return match;

      return { ...match, balance: calculateMatchBalance(team1Players, team2Players) };
    });

    res.json({
      tournament: {
        ...(req.user ? tournament : withoutFinancials(tournament)),
        // Lets the UI show management controls only to someone who can
        // actually use them, instead of offering buttons that 403.
        can_manage: canManageTournament(tournament, req.user),
        can_toggle_sharing: canToggleSharing(tournament, req.user)
      },
      players: canManageTournament(tournament, req.user)
        ? playersResult.rows
        : playersResult.rows.map(withoutByePreference),
      rounds: roundsResult.rows,
      matches
    });
  } catch (error) {
    console.error('Error fetching tournament details:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Tournaments whose roster can be copied into this one.
//
// Players belong to a single tournament, so without this every event starts by
// re-entering the same forty-odd people. Only tournaments the user could manage
// themselves are offered: skill ratings are director-only, and this would
// otherwise be a way to lift another director's ratings out of their event.
router.get('/:id/roster-sources', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    // The join means only tournaments that actually have a roster come back.
    // Every selected column is listed in GROUP BY rather than leaning on
    // Postgres resolving them from the grouped primary key, which keeps the
    // statement portable and its intent obvious.
    const result = await pool.query(`
      SELECT t.id, t.name, t.date, t.status, t.created_at,
             t.created_by, t.allow_shared_management,
             COUNT(p.id)::int AS player_count
      FROM tournaments t
      JOIN players p ON p.tournament_id = t.id
      WHERE t.id <> $1
      GROUP BY t.id, t.name, t.date, t.status, t.created_at,
               t.created_by, t.allow_shared_management
      ORDER BY t.date DESC, t.created_at DESC
    `, [req.params.id]);

    res.json(
      result.rows
        .filter(row => canManageTournament(row, req.user))
        .map(({ created_by, allow_shared_management, ...tournament }) => tournament)
    );
  } catch (error) {
    console.error('Error fetching roster sources:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Copy a roster from another tournament into this one
router.post('/:id/players/copy', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    const { id } = req.params;
    const { sourceTournamentId } = req.body;

    if (!sourceTournamentId) {
      return res.status(400).json({ message: 'Source tournament is required' });
    }

    if (Number(sourceTournamentId) === Number(id)) {
      return res.status(400).json({ message: 'Cannot copy a roster onto itself' });
    }

    if (req.tournament.status !== 'setup') {
      return res.status(400).json({ message: 'Cannot add players to started tournament' });
    }

    const sourceResult = await pool.query(
      'SELECT * FROM tournaments WHERE id = $1', [sourceTournamentId]
    );

    if (sourceResult.rows.length === 0) {
      return res.status(404).json({ message: 'Source tournament not found' });
    }

    if (!canManageTournament(sourceResult.rows[0], req.user)) {
      return res.status(403).json({
        message: 'You can only copy a roster from a tournament you manage'
      });
    }

    // Copied in one statement so a 40-player roster is one round trip rather
    // than 40. Only the roster fields come across — points, matches played and
    // point differential keep their column defaults, since this is a different
    // event.
    //
    // DISTINCT ON collapses names duplicated within the source, keeping the
    // earliest row. The anti-join then drops anyone already on this
    // tournament's list, compared case-insensitively, so running this twice or
    // after adding a few people by hand adds each person exactly once and
    // leaves the existing spelling alone.
    const inserted = await pool.query(`
      INSERT INTO players (tournament_id, name, gender, skill_level, is_setter)
      SELECT $1::int, source.name, source.gender, source.skill_level, source.is_setter
      FROM (
        SELECT DISTINCT ON (LOWER(name)) name, gender, skill_level, is_setter
        FROM players
        WHERE tournament_id = $2::int
        ORDER BY LOWER(name), id
      ) source
      LEFT JOIN players existing
        ON existing.tournament_id = $1::int
       AND LOWER(existing.name) = LOWER(source.name)
      WHERE existing.id IS NULL
      RETURNING *
    `, [id, sourceTournamentId]);

    const availableResult = await pool.query(
      'SELECT COUNT(DISTINCT LOWER(name))::int AS total FROM players WHERE tournament_id = $1::int',
      [sourceTournamentId]
    );

    res.status(201).json({
      added: inserted.rows.length,
      skipped: availableResult.rows[0].total - inserted.rows.length,
      sourceName: sourceResult.rows[0].name,
      players: inserted.rows
    });
  } catch (error) {
    console.error('Error copying roster:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Add player to tournament
router.post('/:id/players', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, gender, skillLevel, isSetter = false } = req.body;
    
    if (!name || !gender || !skillLevel) {
      return res.status(400).json({ message: 'Name, gender, and skill level are required' });
    }
    
    if (!['male', 'female'].includes(gender)) {
      return res.status(400).json({ message: 'Gender must be male or female' });
    }
    
    if (!['AA', 'A', 'BB', 'B'].includes(skillLevel)) {
      return res.status(400).json({ message: 'Skill level must be AA, A, BB, or B' });
    }

    const byeRound = parseByeRound(req.body.preferredByeRound);
    if (byeRound.error) {
      return res.status(400).json({ message: byeRound.error });
    }
    
    // Check tournament exists and is in setup
    const tournamentCheck = await pool.query(
      'SELECT status FROM tournaments WHERE id = $1', [id]
    );
    
    if (tournamentCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Tournament not found' });
    }
    
    if (tournamentCheck.rows[0].status !== 'setup') {
      return res.status(400).json({ message: 'Cannot add players to started tournament' });
    }
    
    const result = await pool.query(`
      INSERT INTO players (tournament_id, name, gender, skill_level, is_setter, preferred_bye_round)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [id, name, gender, skillLevel, isSetter, byeRound.value]);
    
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error adding player:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Update player in tournament
router.put('/:id/players/:playerId', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    const { id, playerId } = req.params;
    const { name, gender, skillLevel, isSetter = false } = req.body;

    if (!name || !gender || !skillLevel) {
      return res.status(400).json({ message: 'Name, gender, and skill level are required' });
    }

    if (!['male', 'female'].includes(gender)) {
      return res.status(400).json({ message: 'Gender must be male or female' });
    }

    if (!['AA', 'A', 'BB', 'B'].includes(skillLevel)) {
      return res.status(400).json({ message: 'Skill level must be AA, A, BB, or B' });
    }

    // Left alone when the request doesn't mention it, so an older client
    // saving a name change can't wipe a chosen bye round
    const byeRoundGiven = Object.prototype.hasOwnProperty.call(req.body, 'preferredByeRound');
    const byeRound = parseByeRound(req.body.preferredByeRound);
    if (byeRound.error) {
      return res.status(400).json({ message: byeRound.error });
    }

    // Check tournament exists and is in setup
    const tournamentCheck = await pool.query(
      'SELECT status FROM tournaments WHERE id = $1', [id]
    );

    if (tournamentCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    if (tournamentCheck.rows[0].status !== 'setup') {
      return res.status(400).json({ message: 'Cannot edit players in started tournament' });
    }

    // Update the player
    const result = await pool.query(`
      UPDATE players
      SET name = $1, gender = $2, skill_level = $3, is_setter = $4,
          preferred_bye_round = CASE WHEN $7 THEN $8::int ELSE preferred_bye_round END
      WHERE id = $5 AND tournament_id = $6
      RETURNING *
    `, [name, gender, skillLevel, isSetter, playerId, id, byeRoundGiven, byeRound.value]);

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Player not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating player:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Withdraw a player from a tournament that is already under way.
//
// There is rarely a spare body at these events — everyone present is playing —
// so the departing player is not replaced. Instead their team would be left
// both a player short and weakened by exactly whoever left, which on a
// three-court draw turns one court into a blowout. So the remaining players are
// reassigned across the teams of every match still unplayed, spreading the
// shortfall and compensating the short side with stronger players.
//
// One-way on purpose: a player who returns cannot get back the matches their
// team already played without them.
router.post('/:id/players/:playerId/withdraw', authenticateToken, requireTournamentManager, async (req, res) => {
  const client = await pool.connect();

  try {
    const { id, playerId } = req.params;

    if (req.tournament.status !== 'in_progress') {
      return res.status(400).json({
        message: req.tournament.status === 'setup'
          ? 'Tournament has not started — remove the player from the roster instead'
          : 'Cannot withdraw a player from a completed tournament'
      });
    }

    const playerResult = await client.query(
      'SELECT * FROM players WHERE id = $1 AND tournament_id = $2', [playerId, id]
    );

    if (playerResult.rows.length === 0) {
      return res.status(404).json({ message: 'Player not found in this tournament' });
    }

    const player = playerResult.rows[0];

    if (player.is_withdrawn) {
      return res.status(400).json({ message: `${player.name} has already withdrawn` });
    }

    await client.query('BEGIN');

    // Every team in the tournament, with its roster
    const rowsResult = await client.query(`
      SELECT r.id AS round_id, r.round_number,
             t.id AS team_id, t.team_number, t.court, t.is_bye_team,
             p.id AS player_id, p.name, p.gender, p.skill_level, p.is_setter
      FROM rounds r
      JOIN teams t ON t.round_id = r.id
      LEFT JOIN team_players tp ON tp.team_id = t.id
      LEFT JOIN players p ON p.id = tp.player_id
      WHERE r.tournament_id = $1
      ORDER BY r.round_number, t.team_number
    `, [id]);

    const matchesResult = await client.query(`
      SELECT m.id, m.round_id, m.court, m.team1_id, m.team2_id, m.is_completed
      FROM matches m
      JOIN rounds r ON r.id = m.round_id
      WHERE r.tournament_id = $1
    `, [id]);

    const teamsById = new Map();
    const roundsByNumber = new Map();

    for (const row of rowsResult.rows) {
      if (!teamsById.has(row.team_id)) {
        const team = {
          id: row.team_id,
          roundId: row.round_id,
          roundNumber: row.round_number,
          teamNumber: row.team_number,
          isByeTeam: row.is_bye_team,
          players: []
        };
        teamsById.set(row.team_id, team);

        if (!roundsByNumber.has(row.round_number)) {
          roundsByNumber.set(row.round_number, { roundNumber: row.round_number, teams: [] });
        }
        roundsByNumber.get(row.round_number).teams.push(team);
      }

      if (row.player_id) {
        teamsById.get(row.team_id).players.push({
          id: row.player_id,
          name: row.name,
          gender: row.gender,
          skill_level: row.skill_level,
          is_setter: row.is_setter
        });
      }
    }

    // Teammate history starts from matches actually played, then accumulates as
    // each unplayed round is rebalanced, so the remaining schedule keeps
    // rotating partners rather than repeating them.
    const teammateHistory = {};
    const recordTeam = (players) => {
      for (let i = 0; i < players.length; i++) {
        for (let j = i + 1; j < players.length; j++) {
          const [a, b] = [players[i].id, players[j].id];
          teammateHistory[a] = teammateHistory[a] || {};
          teammateHistory[b] = teammateHistory[b] || {};
          teammateHistory[a][b] = (teammateHistory[a][b] || 0) + 1;
          teammateHistory[b][a] = (teammateHistory[b][a] || 0) + 1;
        }
      }
    };

    const completedTeamIds = new Set();
    for (const match of matchesResult.rows) {
      if (match.is_completed) {
        completedTeamIds.add(match.team1_id);
        completedTeamIds.add(match.team2_id);
      }
    }

    for (const teamId of completedTeamIds) {
      const team = teamsById.get(teamId);
      if (team) recordTeam(team.players);
    }

    const rebalancedTeamIds = new Set();
    const byeTeamIdsToClear = [];
    const roundSummaries = [];

    const sortedRounds = [...roundsByNumber.values()].sort((a, b) => a.roundNumber - b.roundNumber);

    for (const round of sortedRounds) {
      const roundMatches = matchesResult.rows.filter(m => {
        const team = teamsById.get(m.team1_id);
        return team && team.roundNumber === round.roundNumber;
      });

      // A round counts as played once any of its courts has a final score. Its
      // bye list is history too, so the departing player stays on it.
      const roundHasBeenPlayed = roundMatches.some(m => m.is_completed);

      // Bye teams carry no match, so they are handled separately: someone who
      // has left is not sitting out a round they will not attend. Queued rather
      // than written here, so that nothing has touched the database yet if a
      // later round turns out to breach the team-size floor.
      if (!roundHasBeenPlayed) {
        for (const team of round.teams) {
          if (team.isByeTeam && team.players.some(p => p.id === player.id)) {
            byeTeamIdsToClear.push(team.id);
          }
        }
      }

      const pairs = roundMatches
        .filter(m => !m.is_completed)
        .map(m => ({
          court: m.court,
          teamA: teamsById.get(m.team1_id),
          teamB: teamsById.get(m.team2_id)
        }))
        .filter(pair => pair.teamA && pair.teamB);

      if (pairs.length === 0) continue;

      const wasPlaying = pairs.some(pair =>
        [pair.teamA, pair.teamB].some(t => t.players.some(p => p.id === player.id))
      );

      for (const pair of pairs) {
        for (const team of [pair.teamA, pair.teamB]) {
          team.players = team.players.filter(p => p.id !== player.id);
        }
      }

      // Nothing to do for a round the player was already sitting out
      if (!wasPlaying) {
        pairs.forEach(pair => { recordTeam(pair.teamA.players); recordTeam(pair.teamB.players); });
        continue;
      }

      let outcome;
      try {
        outcome = rebalanceUnplayedMatches(pairs, {
          minPlayersPerTeam: req.tournament.min_players_per_team,
          teammateHistory,
          lockedPlayerIds: req.tournament.court_one_player_id != null
            ? [req.tournament.court_one_player_id]
            : []
        });
      } catch (rebalanceError) {
        // Reached before any statement has modified a row, so this leaves the
        // tournament exactly as it was; the rollback is belt and braces.
        await client.query('ROLLBACK');
        return res.status(400).json({
          message: `Cannot withdraw ${player.name}: ${rebalanceError.message}. ` +
                   'Regenerate the tournament for the reduced roster instead.'
        });
      }

      for (const pair of pairs) {
        for (const team of [pair.teamA, pair.teamB]) {
          rebalancedTeamIds.add(team.id);
          recordTeam(team.players);
        }
      }

      roundSummaries.push({
        round: round.roundNumber,
        smallestTeam: outcome.smallestTeam,
        worstCourtGapBefore: Number(outcome.worstSkillGapBefore.toFixed(2)),
        worstCourtGapAfter: Number(outcome.worstSkillGapAfter.toFixed(2))
      });
    }

    // Every round has rebalanced successfully by this point, so the writes can
    // go in: first the bye lists the player no longer belongs on.
    for (const teamId of byeTeamIdsToClear) {
      await client.query(
        'DELETE FROM team_players WHERE team_id = $1 AND player_id = $2',
        [teamId, player.id]
      );
    }

    // Rewrite the rosters of every team that was rebalanced. Teams belonging to
    // a completed match are never in this set, so scored results are untouched.
    for (const teamId of rebalancedTeamIds) {
      await client.query('DELETE FROM team_players WHERE team_id = $1', [teamId]);

      for (const teamPlayer of teamsById.get(teamId).players) {
        await client.query(
          'INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)',
          [teamId, teamPlayer.id]
        );
      }
    }

    await client.query('UPDATE players SET is_withdrawn = TRUE WHERE id = $1', [player.id]);

    // A pinned player who leaves no longer has a match to keep on court 1
    if (req.tournament.court_one_player_id === player.id) {
      await client.query('UPDATE tournaments SET court_one_player_id = NULL WHERE id = $1', [id]);
    }

    await client.query('COMMIT');

    res.json({
      message: `${player.name} has withdrawn`,
      player: { id: player.id, name: player.name },
      roundsRebalanced: roundSummaries,
      teamsChanged: rebalancedTeamIds.size
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error withdrawing player:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    client.release();
  }
});

// Remove player from tournament
router.delete('/:id/players/:playerId', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    const { id, playerId } = req.params;
    
    // Check tournament is in setup
    const tournamentCheck = await pool.query(
      'SELECT status FROM tournaments WHERE id = $1', [id]
    );
    
    if (tournamentCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Tournament not found' });
    }
    
    if (tournamentCheck.rows[0].status !== 'setup') {
      return res.status(400).json({ message: 'Cannot remove players from started tournament' });
    }
    
    const result = await pool.query(
      'DELETE FROM players WHERE id = $1 AND tournament_id = $2 RETURNING name',
      [playerId, id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Player not found' });
    }
    
    res.json({ message: `Player ${result.rows[0].name} removed` });
  } catch (error) {
    console.error('Error removing player:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// The optional court 1 pin arrives as a player id from the start / regenerate
// dialogs. Resolved against the roster already loaded, so a stale or foreign id
// is refused before any transaction opens. Returns { id } or { error }.
function resolveCourtOnePlayer(rawId, players) {
  if (rawId === undefined || rawId === null || rawId === '') return { id: null };

  const id = Number(rawId);
  const player = Number.isInteger(id) ? players.find(p => p.id === id) : null;

  if (!player) return { error: 'The court 1 player is not on this tournament\'s roster' };
  if (player.is_withdrawn) return { error: `${player.name} has withdrawn and cannot be pinned to court 1` };
  return { id };
}

// How many rounds the current roster would produce and how many byes each has,
// so the setup screen can offer real round numbers for a chosen bye round and
// flag the ones that won't fit before the director presses Start.
//
// Optional ?byePins=<json> previews unsaved choices from the start dialog in
// the same { playerId: round | null } shape /start accepts.
router.get('/:id/structure-preview', authenticateToken, requireTournamentManager, async (req, res) => {
  const { id } = req.params;
  const tournament = req.tournament;

  try {
    const playersResult = await pool.query(
      'SELECT * FROM players WHERE tournament_id = $1 ORDER BY id', [id]
    );
    const players = playersResult.rows;

    if (req.query.byePins) {
      let raw;
      try {
        raw = JSON.parse(req.query.byePins);
      } catch (e) {
        return res.status(400).json({ message: 'byePins must be JSON' });
      }
      const parsed = parseByePins(raw, players);
      if (parsed.error) return res.status(400).json({ message: parsed.error });
      for (const [playerId, round] of parsed.pins) {
        players.find(p => p.id === playerId).preferred_bye_round = round;
      }
    }

    if (players.length < tournament.min_players_per_team * 2) {
      return res.json({ available: false, reason: 'Not enough players yet' });
    }

    const settings = {
      courtsAvailable: tournament.courts_available,
      minPlayersPerTeam: tournament.min_players_per_team,
      matchesPerPlayer: tournament.matches_per_player,
      allowSevenPlayerTeams: tournament.allow_seven_player_teams === true
    };

    let structure;
    try {
      structure = quietly(() => calculateOptimalStructure(players.length, settings));
    } catch (error) {
      return res.json({ available: false, reason: error.message });
    }

    const byeSlots = structure.flexibleRounds.map(round => players.length - round.playersPlaying);
    const { warnings } = resolveByePins(players, structure.flexibleRounds);

    res.json({
      available: true,
      rounds: structure.flexibleRounds.length,
      byeSlots,
      byeWarnings: warnings
    });
  } catch (error) {
    console.error('Error previewing structure:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Start tournament (generate all teams and rounds at once) - FIXED TO NOT PRE-COUNT MATCHES
// FIXED VERSION of the Start Tournament Route
// Replace the existing router.post('/:id/start', ...) route with this updated version

router.post('/:id/start', authenticateToken, requireTournamentManager, async (req, res) => {
  const { id } = req.params;
  const { finalByePlayerName } = req.body;

  // requireTournamentManager already loaded and authorised the row, so the
  // lookup that used to be here was redundant
  const tournament = req.tournament;

  if (tournament.status !== 'setup') {
    return res.status(400).json({ message: 'Tournament already started' });
  }

  // Read and validate the roster before opening a transaction. These refusals
  // used to return from inside one without rolling back, handing the pool a
  // client with the transaction still open.
  const playersResult = await pool.query('SELECT * FROM players WHERE tournament_id = $1', [id]);
  const players = playersResult.rows;

  if (players.length < tournament.min_players_per_team * 2) {
    return res.status(400).json({ message: 'Not enough players to start tournament' });
  }

  const courtOne = resolveCourtOnePlayer(req.body.courtOnePlayerId, players);
  if (courtOne.error) {
    return res.status(400).json({ message: courtOne.error });
  }

  const byePins = parseByePins(req.body.byePins, players);
  if (byePins.error) {
    return res.status(400).json({ message: byePins.error });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Chosen bye rounds set in the dialog are saved with the roster, so a
    // later regenerate starts from them
    await applyByePins(client, id, players, byePins.pins);

    // Generate all rounds at once
    const settings = {
      courtsAvailable: tournament.courts_available,
      minPlayersPerTeam: tournament.min_players_per_team,
      matchesPerPlayer: tournament.matches_per_player,
      allowSevenPlayerTeams: tournament.allow_seven_player_teams === true,
      finalByePlayerName: finalByePlayerName || null,
      courtOnePlayerId: courtOne.id
    };

    // Saved so that a later withdrawal rebalance knows to keep this player put
    await client.query(
      'UPDATE tournaments SET court_one_player_id = $1 WHERE id = $2',
      [courtOne.id, id]
    );
    
    console.log(`\n=== Starting Tournament Generation ===`);
    console.log(`Players: ${players.length}, Courts: ${settings.courtsAvailable}, Min per team: ${settings.minPlayersPerTeam}, Matches per player: ${settings.matchesPerPlayer}`);
    
    // FIXED: Handle the new return format from generateAllRounds
    const generationResult = generateAllRounds(players, settings);
    const allRounds = generationResult.rounds || generationResult; // Support both formats
    
    console.log(`\n=== Database Insertion ===`);
    console.log(`Generated ${allRounds.length} rounds for tournament ${id}`);
    
    // Create all rounds, teams, and matches in the database
    for (let roundIndex = 0; roundIndex < allRounds.length; roundIndex++) {
      const roundData = allRounds[roundIndex];
      console.log(`\nCreating Round ${roundData.roundNumber}: ${roundData.teams.length} teams, ${roundData.matches.length} matches`);
      
      // Create round
      const roundResult = await client.query(`
        INSERT INTO rounds (tournament_id, round_number) 
        VALUES ($1, $2) RETURNING id
      `, [id, roundData.roundNumber]);
      const roundId = roundResult.rows[0].id;
      
      // Create playing teams and assign players
      const teamIdMap = {}; // Track team IDs for match creation
      let playingTeamCount = 0;

      for (let i = 0; i < roundData.teams.length; i++) {
        const team = roundData.teams[i];
        
        if (team.is_bye_team) {
          // Handle bye team separately
          console.log(`  Bye team: ${team.players.length} players`);
          const byeTeamResult = await client.query(`
            INSERT INTO teams (round_id, team_number, court, is_bye_team) 
            VALUES ($1, $2, NULL, true) RETURNING id
          `, [roundId, i + 1]);
          
          const byeTeamId = byeTeamResult.rows[0].id;
          
          // Assign bye players to bye team
          for (const player of team.players) {
            await client.query(`
              INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)
            `, [byeTeamId, player.id]);
          }
        } else {
          // Handle playing team
          playingTeamCount++;
          // Use the court assignment from the team generator instead of recalculating
          // The team.court value is set by assignCourtsAcrossRounds to match the match court
          const court = team.court;
          
          const teamResult = await client.query(`
            INSERT INTO teams (round_id, team_number, court, is_bye_team) 
            VALUES ($1, $2, $3, false) RETURNING id
          `, [roundId, i + 1, court]);
          
          const teamId = teamResult.rows[0].id;
          teamIdMap[i] = teamId;
          
          console.log(`  Team ${i + 1}: ${team.players.length} players on Court ${court}`);
          
          // Assign players to team
          for (const player of team.players) {
            await client.query(`
              INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)
            `, [teamId, player.id]);
          }
        }
      }
      
      // Create "On Bye" team if there are bye players
      if (roundData.byePlayers && roundData.byePlayers.length > 0) {
        console.log(`  Bye team: ${roundData.byePlayers.length} players`);
        const byeTeamResult = await client.query(`
          INSERT INTO teams (round_id, team_number, court, is_bye_team) 
          VALUES ($1, $2, NULL, true) RETURNING id
        `, [roundId, roundData.teams.length + 1]);
        
        const byeTeamId = byeTeamResult.rows[0].id;
        
        // Assign bye players to bye team
        for (const player of roundData.byePlayers) {
          await client.query(`
            INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)
          `, [byeTeamId, player.id]);
        }
      } else {
        console.log(`  No bye players for round ${roundData.roundNumber}`);
      }
      
      // Create matches - but DON'T count them as played yet
      for (let matchIndex = 0; matchIndex < roundData.matches.length; matchIndex++) {
        const match = roundData.matches[matchIndex];
        const team1Index = roundData.teams.indexOf(match.team1);
        const team2Index = roundData.teams.indexOf(match.team2);
        
        console.log(`    Match ${matchIndex + 1}: Team ${team1Index + 1} vs Team ${team2Index + 1} on Court ${match.court}`);
        
        // Insert match
        await client.query(`
          INSERT INTO matches (round_id, team1_id, team2_id, court) 
          VALUES ($1, $2, $3, $4)
        `, [roundId, teamIdMap[team1Index], teamIdMap[team2Index], match.court]);
      }
    }
    
    // CRITICAL FIX: DO NOT update player match counts here
    // Let them start at 0 and increment only when matches are actually completed
    console.log(`\n=== Tournament Started ===`);
    console.log(`All players start with 0 matches played. Counts will increment as matches are completed.`);
    
    // Update tournament status
    await client.query('UPDATE tournaments SET status = $1 WHERE id = $2', ['in_progress', id]);
    
    await client.query('COMMIT');
    res.json({ 
      message: 'Tournament started successfully',
      roundsGenerated: allRounds.length,
      byeWarnings: generationResult.byeWarnings || [],
      totalByePlayers: allRounds.reduce((sum, round) => sum + (round.totalByePlayers || 0), 0)
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error starting tournament:', error);
    res.status(500).json({ message: 'Server error: ' + error.message });
  } finally {
    client.release();
  }
});

// Submit match scores (no authentication required) - UPDATED WITH POINT DIFFERENTIAL AND PARTIAL SUBMISSION
// The score change log, for the director. Scoring is open to anyone with the
// link, so this is how a disagreement on the day gets settled and an accidental
// overwrite gets traced.
router.get('/:id/score-events', authenticateToken, requireTournamentManager, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);

    const result = await pool.query(`
      SELECT e.id, e.match_id, e.created_at,
             e.previous_team1_game1_score, e.previous_team1_game2_score,
             e.previous_team2_game1_score, e.previous_team2_game2_score,
             e.previous_is_completed,
             e.team1_game1_score, e.team1_game2_score,
             e.team2_game1_score, e.team2_game2_score, e.is_completed,
             e.changed_by_username, e.client_ip, e.device_label,
             r.round_number, m.court,
             t1.team_number AS team1_number, t2.team_number AS team2_number
      FROM match_score_events e
      JOIN matches m ON m.id = e.match_id
      JOIN rounds r ON r.id = m.round_id
      LEFT JOIN teams t1 ON t1.id = m.team1_id
      LEFT JOIN teams t2 ON t2.id = m.team2_id
      WHERE e.tournament_id = $1
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $2
    `, [req.params.id, limit]);

    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching score events:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// A per-browser id the scoring page sends so two phones on the gym's shared
// address can be told apart. Not authenticated — a hint for tracing an honest
// mistake, never proof of who did something.
function readDeviceLabel(req) {
  const raw = req.get('X-Scorer-Id');
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : null;
}

// optionalAuth so a signed-in director is recorded by name. Scoring itself stays
// open: players enter their own results from the shared link.
router.put('/:id/matches/:matchId/scores', optionalAuth, async (req, res) => {
  const { id, matchId } = req.params;
  const { team1Game1, team1Game2, team2Game1, team2Game2 } = req.body;

  // Validated before a connection is taken. These checks used to run after
  // BEGIN and return without rolling back, which handed a client with an open
  // transaction back to the pool.
  const game1Scores = [team1Game1, team2Game1];
  if (game1Scores.some(score => score === null || score === undefined || isNaN(Number(score)) || Number(score) < 0 || Number(score) > 50)) {
    return res.status(400).json({ message: 'Game 1 scores are required and must be numbers between 0 and 50' });
  }

  const game2Scores = [team1Game2, team2Game2];
  const hasGame2Scores = game2Scores.every(score => score !== null && score !== undefined && score !== '');

  if (hasGame2Scores) {
    if (game2Scores.some(score => isNaN(Number(score)) || Number(score) < 0 || Number(score) > 50)) {
      return res.status(400).json({ message: 'Game 2 scores must be numbers between 0 and 50' });
    }
  }

  // Convert to integers, using null for missing Game 2 scores to preserve them in the database
  const t1g1 = parseInt(team1Game1, 10);
  const t1g2 = hasGame2Scores ? parseInt(team1Game2, 10) : null;
  const t2g1 = parseInt(team2Game1, 10);
  const t2g2 = hasGame2Scores ? parseInt(team2Game2, 10) : null;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // FOR UPDATE OF m serialises two people submitting the same match at once.
    // Without it both could read the same previous scores and each reverse the
    // other's award, leaving player totals wrong rather than merely stale.
    const existingMatchResult = await client.query(`
      SELECT m.id, m.team1_game1_score, m.team1_game2_score,
             m.team2_game1_score, m.team2_game2_score, m.is_completed,
             r.tournament_id, r.round_number, m.court,
             t.status AS tournament_status, t.created_by, t.allow_shared_management
      FROM matches m
      JOIN rounds r ON r.id = m.round_id
      JOIN tournaments t ON t.id = r.tournament_id
      WHERE m.id = $1::integer
      FOR UPDATE OF m
    `, [parseInt(matchId, 10)]);

    const existingMatch = existingMatchResult.rows[0];

    if (!existingMatch) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Match not found' });
    }

    // The route has always taken a tournament id but never checked it, so a
    // match from another tournament could be scored through the wrong URL.
    if (Number(existingMatch.tournament_id) !== Number(id)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Match not found in this tournament' });
    }

    // Standings decide the payouts, so once a tournament is finished a stray
    // submission from a phone still sitting on the page must not reorder them.
    // The director keeps the ability to correct a genuine mistake, and the
    // score log records that they did.
    if (existingMatch.tournament_status === 'completed' &&
        !canManageTournament(existingMatch, req.user)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        message: 'This tournament is completed — scores can no longer be changed'
      });
    }

    // If match has any existing scores, we need to subtract them before adding new scores
    const hasExistingScores = (
      existingMatch.team1_game1_score !== null ||
      existingMatch.team1_game2_score !== null ||
      existingMatch.team2_game1_score !== null ||
      existingMatch.team2_game2_score !== null
    );

    // If updating existing scores, subtract old scores and differentials from player totals first
    if (hasExistingScores) {
      const oldT1Total = (existingMatch.team1_game1_score || 0) + (existingMatch.team1_game2_score || 0);
      const oldT2Total = (existingMatch.team2_game1_score || 0) + (existingMatch.team2_game2_score || 0);
      const oldT1Differential = oldT1Total - oldT2Total;
      const oldT2Differential = oldT2Total - oldT1Total;

      // Get team players and subtract old scores and differentials
      const teamPlayersResult = await client.query(`
        SELECT tp.player_id, 
          CASE WHEN tp.team_id = m.team1_id 
               THEN $1::integer
               ELSE $2::integer 
          END as old_points_to_subtract,
          CASE WHEN tp.team_id = m.team1_id 
               THEN $3::integer
               ELSE $4::integer 
          END as old_differential_to_subtract
        FROM team_players tp
        JOIN matches m ON (tp.team_id = m.team1_id OR tp.team_id = m.team2_id)
        WHERE m.id = $5::integer
      `, [oldT1Total, oldT2Total, oldT1Differential, oldT2Differential, parseInt(matchId, 10)]);

      // Subtract old points, differential, and decrement match count
      for (const player of teamPlayersResult.rows) {
        await client.query(`
          UPDATE players 
          SET total_points = total_points - $1::integer,
              point_differential = point_differential - $2::integer,
              matches_played = matches_played - 1
          WHERE id = $3::integer
        `, [
          parseInt(player.old_points_to_subtract, 10), 
          parseInt(player.old_differential_to_subtract, 10),
          parseInt(player.player_id, 10)
        ]);
      }
    }

    // Update match scores with explicit integer casting
    // Only mark as completed if both games have scores
    const isCompleted = hasGame2Scores;

    await client.query(`
      UPDATE matches 
      SET team1_game1_score = $1::integer, team1_game2_score = $2::integer, 
          team2_game1_score = $3::integer, team2_game2_score = $4::integer, 
          is_completed = $5
      WHERE id = $6::integer
    `, [t1g1, t1g2, t2g1, t2g2, isCompleted, parseInt(matchId, 10)]);

    // Calculate new totals and differentials (using 0 for missing Game 2 scores in calculations)
    const newT1Total = t1g1 + (t1g2 || 0);
    const newT2Total = t2g1 + (t2g2 || 0);
    const newT1Differential = newT1Total - newT2Total; // Team 1's perspective
    const newT2Differential = newT2Total - newT1Total; // Team 2's perspective

    // Get team players to add new points, differential, and increment match count
    const teamPlayersResult = await client.query(`
      SELECT tp.player_id, 
        CASE WHEN tp.team_id = m.team1_id 
             THEN ($1::integer + COALESCE($2::integer, 0))
             ELSE ($3::integer + COALESCE($4::integer, 0)) 
        END as points_earned,
        CASE WHEN tp.team_id = m.team1_id 
             THEN $5::integer
             ELSE $6::integer 
        END as differential_earned
      FROM team_players tp
      JOIN matches m ON (tp.team_id = m.team1_id OR tp.team_id = m.team2_id)
      WHERE m.id = $7::integer
    `, [t1g1, t1g2, t2g1, t2g2, newT1Differential, newT2Differential, parseInt(matchId, 10)]);

    // Add new points, differential, and increment match count
    for (const player of teamPlayersResult.rows) {
      await client.query(`
        UPDATE players 
        SET total_points = total_points + $1::integer, 
            point_differential = point_differential + $2::integer,
            matches_played = matches_played + 1
        WHERE id = $3::integer
      `, [
        parseInt(player.points_earned, 10), 
        parseInt(player.differential_earned, 10),
        parseInt(player.player_id, 10)
      ]);
    }

    // Record what happened, inside the same transaction, so the log can never
    // disagree with the scores it describes.
    await client.query(`
      INSERT INTO match_score_events (
        match_id, tournament_id,
        previous_team1_game1_score, previous_team1_game2_score,
        previous_team2_game1_score, previous_team2_game2_score,
        previous_is_completed,
        team1_game1_score, team1_game2_score,
        team2_game1_score, team2_game2_score, is_completed,
        changed_by, changed_by_username, client_ip, device_label
      ) VALUES (
        $1::integer, $2::integer,
        $3, $4, $5, $6, $7,
        $8::integer, $9, $10::integer, $11, $12,
        $13, $14, $15, $16
      )
    `, [
      parseInt(matchId, 10), Number(id),
      hasExistingScores ? existingMatch.team1_game1_score : null,
      hasExistingScores ? existingMatch.team1_game2_score : null,
      hasExistingScores ? existingMatch.team2_game1_score : null,
      hasExistingScores ? existingMatch.team2_game2_score : null,
      hasExistingScores ? existingMatch.is_completed : null,
      t1g1, t1g2, t2g1, t2g2, isCompleted,
      req.user ? req.user.id : null,
      req.user ? req.user.username : null,
      req.ip ? String(req.ip).slice(0, 45) : null,
      readDeviceLabel(req)
    ]);

    await client.query('COMMIT');
    res.json({ message: 'Scores updated successfully' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating scores:', error);
    res.status(500).json({ message: 'Server error updating scores' });
  } finally {
    client.release();
  }
});

// Complete tournament - ALSO FIXED
router.post('/:id/complete', authenticateToken, requireTournamentManager, async (req, res) => {
  const { id } = req.params;

  // requireTournamentManager already loaded and authorised the tournament, so
  // the old lookup here was redundant - and its 404 returned from inside the
  // transaction without rolling back, handing an open transaction to the pool.
  if (req.tournament.status !== 'in_progress') {
    return res.status(400).json({
      message: req.tournament.status === 'completed'
        ? 'Tournament is already completed'
        : 'Tournament has not been started yet'
    });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Same standings and payout code the results endpoint uses. Keeping a
    // second copy here is what previously left this response without the
    // payout_rank and is_withdrawn columns the results panel reads.
    const standings = await fetchStandings(client, id);

    const { payouts, totalPool, hasPayouts } = calculatePayouts({
      playerCount: standings.length,
      entryFee: req.tournament.entry_fee,
      directorCost: req.tournament.director_cost
    });

    await client.query('UPDATE tournaments SET status = $1 WHERE id = $2', ['completed', id]);

    await client.query('COMMIT');

    res.json({
      message: 'Tournament completed successfully',
      standings,
      payouts,
      totalPool,
      hasPayouts
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error completing tournament:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    client.release();
  }
});

// Delete tournament (authenticated users only)
router.delete('/:id', authenticateToken, requireTournamentManager, async (req, res) => {
  const { id } = req.params;

  // requireTournamentManager has already loaded the row, and checking before
  // BEGIN means a refusal cannot leave an open transaction in the pool.
  if (req.tournament.status === 'completed') {
    return res.status(400).json({ message: 'Cannot delete completed tournaments' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Delete tournament (cascade will handle related records)
    await client.query('DELETE FROM tournaments WHERE id = $1', [id]);
    
    await client.query('COMMIT');
    res.json({ message: 'Tournament deleted successfully' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error deleting tournament:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    client.release();
  }
});

// Re-generate teams (authenticated users only) - NEW ROUTE
// FIXED VERSION of the Regenerate Teams Route
// Replace the existing router.post('/:id/regenerate', ...) route with this updated version

router.post('/:id/regenerate', authenticateToken, requireTournamentManager, async (req, res) => {
  const { id } = req.params;
  const { finalByePlayerName } = req.body;

  const tournament = req.tournament;

  if (tournament.status === 'completed') {
    return res.status(400).json({ message: 'Cannot regenerate completed tournaments' });
  }

  if (tournament.status === 'setup') {
    return res.status(400).json({ message: 'Tournament has not been started yet' });
  }

  // The roster is read and checked before anything is deleted. This check used
  // to sit *after* the rounds had been wiped and returned without rolling back,
  // so a tournament that failed it was left destroyed inside an abandoned
  // transaction - the worst of the leaks.
  const playersResult = await pool.query('SELECT * FROM players WHERE tournament_id = $1', [id]);
  const players = playersResult.rows;

  if (players.length < tournament.min_players_per_team * 2) {
    return res.status(400).json({ message: 'Not enough players to regenerate tournament' });
  }

  const courtOne = resolveCourtOnePlayer(req.body.courtOnePlayerId, players);
  if (courtOne.error) {
    return res.status(400).json({ message: courtOne.error });
  }

  const byePins = parseByePins(req.body.byePins, players);
  if (byePins.error) {
    return res.status(400).json({ message: byePins.error });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Chosen bye rounds set in the dialog are saved with the roster, so a
    // later regenerate starts from them
    await applyByePins(client, id, players, byePins.pins);

    console.log(`\n=== Regenerating Tournament ${id} ===`);

    // Step 1: Delete all existing rounds, teams, and matches (but keep players and their original data)
    await client.query('DELETE FROM matches WHERE round_id IN (SELECT id FROM rounds WHERE tournament_id = $1)', [id]);
    await client.query('DELETE FROM team_players WHERE team_id IN (SELECT id FROM teams WHERE round_id IN (SELECT id FROM rounds WHERE tournament_id = $1))', [id]);
    await client.query('DELETE FROM teams WHERE round_id IN (SELECT id FROM rounds WHERE tournament_id = $1)', [id]);
    await client.query('DELETE FROM rounds WHERE tournament_id = $1', [id]);

    // Step 2: Reset all player match counts, points, and point differentials to zero
    await client.query('UPDATE players SET matches_played = 0, total_points = 0, point_differential = 0 WHERE tournament_id = $1', [id]);

    console.log('Cleared existing tournament structure and reset player stats');

    // Step 3: Generate new tournament structure
    const settings = {
      courtsAvailable: tournament.courts_available,
      minPlayersPerTeam: tournament.min_players_per_team,
      matchesPerPlayer: tournament.matches_per_player,
      allowSevenPlayerTeams: tournament.allow_seven_player_teams === true,
      finalByePlayerName: finalByePlayerName || null,
      courtOnePlayerId: courtOne.id
    };

    // Saved so that a later withdrawal rebalance knows to keep this player put
    await client.query(
      'UPDATE tournaments SET court_one_player_id = $1 WHERE id = $2',
      [courtOne.id, id]
    );
    
    console.log(`Regenerating with ${players.length} players`);
    
    // FIXED: Handle the new return format from generateAllRounds
    const generationResult = generateAllRounds(players, settings);
    const allRounds = generationResult.rounds || generationResult; // Support both formats
    
    console.log(`Generated ${allRounds.length} new rounds`);
    
    // Step 5: Create new rounds, teams, and matches in database
    for (let roundIndex = 0; roundIndex < allRounds.length; roundIndex++) {
      const roundData = allRounds[roundIndex];
      
      // Create round
      const roundResult = await client.query(`
        INSERT INTO rounds (tournament_id, round_number) 
        VALUES ($1, $2) RETURNING id
      `, [id, roundData.roundNumber]);
      const roundId = roundResult.rows[0].id;
      
      // Create teams (playing and bye teams)
      const teamIdMap = {};
      let playingTeamCount = 0;
      let byeTeamCreated = false;
      
      for (let i = 0; i < roundData.teams.length; i++) {
        const team = roundData.teams[i];
        
        if (team.is_bye_team) {
          // Handle bye team separately
          console.log(`  Bye team: ${team.players.length} players`);
          const byeTeamResult = await client.query(`
            INSERT INTO teams (round_id, team_number, court, is_bye_team) 
            VALUES ($1, $2, NULL, true) RETURNING id
          `, [roundId, i + 1]);
          
          const byeTeamId = byeTeamResult.rows[0].id;
          byeTeamCreated = true;
          
          // Assign bye players to bye team
          for (const player of team.players) {
            await client.query(`
              INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)
            `, [byeTeamId, player.id]);
          }
        } else {
          // Handle playing team
          playingTeamCount++;
          // Use the court assignment from the team generator instead of recalculating
          // The team.court value is set by assignCourtsAcrossRounds to match the match court
          const court = team.court;
          
          const teamResult = await client.query(`
            INSERT INTO teams (round_id, team_number, court, is_bye_team) 
            VALUES ($1, $2, $3, false) RETURNING id
          `, [roundId, i + 1, court]);
          
          const teamId = teamResult.rows[0].id;
          teamIdMap[i] = teamId;
          
          console.log(`  Team ${i + 1}: ${team.players.length} players on Court ${court}`);
          
          // Assign players to team
          for (const player of team.players) {
            await client.query(`
              INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)
            `, [teamId, player.id]);
          }
        }
      }
      
      // Create bye team if needed (only if not already created above)
      if (!byeTeamCreated && roundData.byePlayers && roundData.byePlayers.length > 0) {
        console.log(`  Creating additional bye team: ${roundData.byePlayers.length} players`);
        const byeTeamResult = await client.query(`
          INSERT INTO teams (round_id, team_number, court, is_bye_team) 
          VALUES ($1, $2, NULL, true) RETURNING id
        `, [roundId, roundData.teams.length + 1]);
        
        const byeTeamId = byeTeamResult.rows[0].id;
        
        for (const player of roundData.byePlayers) {
          await client.query(`
            INSERT INTO team_players (team_id, player_id) VALUES ($1, $2)
          `, [byeTeamId, player.id]);
        }
      }
      
      // Create matches
      for (let matchIndex = 0; matchIndex < roundData.matches.length; matchIndex++) {
        const match = roundData.matches[matchIndex];
        const team1Index = roundData.teams.indexOf(match.team1);
        const team2Index = roundData.teams.indexOf(match.team2);
        
        await client.query(`
          INSERT INTO matches (round_id, team1_id, team2_id, court) 
          VALUES ($1, $2, $3, $4)
        `, [roundId, teamIdMap[team1Index], teamIdMap[team2Index], match.court]);
      }
    }
    
    await client.query('COMMIT');
    console.log('Tournament regeneration completed successfully');
    
    res.json({ 
      message: 'Tournament teams regenerated successfully',
      roundsGenerated: allRounds.length,
      byeWarnings: generationResult.byeWarnings || []
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error regenerating tournament:', error);
    res.status(500).json({ message: 'Server error: ' + error.message });
  } finally {
    client.release();
  }
});

module.exports = router;