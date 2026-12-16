-- Users table
CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    is_super_admin BOOLEAN DEFAULT FALSE,
    -- NULL means the password has never been changed. Any JWT issued before
    -- this timestamp is rejected, so a password change signs out other devices.
    password_changed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Tournaments table
CREATE TABLE tournaments (
    id SERIAL PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    date DATE NOT NULL,
    location VARCHAR(100) NOT NULL,
    courts_available INTEGER DEFAULT 3,
    min_players_per_team INTEGER DEFAULT 5,
    matches_per_player INTEGER DEFAULT 4,
    -- Off by default: an extra round with byes is preferred over a 7-player
    -- team, where someone rotates off the court every rotation.
    allow_seven_player_teams BOOLEAN DEFAULT FALSE,
    -- Off by default: a tournament is managed by the director who created it,
    -- and by super admins. Turning this on lets any signed-in user change or
    -- delete it, for events run by more than one person.
    allow_shared_management BOOLEAN DEFAULT FALSE,
    entry_fee DECIMAL(10,2) DEFAULT 0,
    director_cost DECIMAL(10,2) DEFAULT 0,
    status VARCHAR(20) DEFAULT 'setup', -- 'setup', 'in_progress', 'completed'
    created_by INTEGER REFERENCES users(id),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Players table
CREATE TABLE players (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER REFERENCES tournaments(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    gender VARCHAR(10) NOT NULL, -- 'male', 'female'
    skill_level VARCHAR(2) NOT NULL, -- 'AA', 'A', 'BB', 'B'
    is_setter BOOLEAN DEFAULT FALSE,
    -- Set when a player leaves partway through. They keep the points they
    -- earned and stay in the standings, but are not eligible for a payout and
    -- are dropped from the teams of any match still unplayed. One-way.
    is_withdrawn BOOLEAN DEFAULT FALSE,
    -- Round the director wants this player to sit out (late arrival, a
    -- mid-event errand). NULL means automatic. Honoured when the round exists
    -- and has a bye slot, otherwise dropped with a warning at start.
    preferred_bye_round INTEGER,
    total_points INTEGER DEFAULT 0,
    matches_played INTEGER DEFAULT 0,
    -- Points scored minus points allowed, the tiebreaker on the leaderboard.
    -- Existing databases get this from a migration in scripts/initDb.js; it
    -- belongs here too or a fresh install has no such column and the results
    -- page fails on the standings query.
    point_differential INTEGER DEFAULT 0
);

-- Optional: this player's match is always put on court 1 (the director runs the
-- event from a laptop by court 1). Added here rather than in CREATE TABLE
-- tournaments because players is created after it.
ALTER TABLE tournaments
    ADD COLUMN court_one_player_id INTEGER REFERENCES players(id) ON DELETE SET NULL;

-- Rounds table
CREATE TABLE rounds (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER REFERENCES tournaments(id) ON DELETE CASCADE,
    round_number INTEGER NOT NULL
);

-- Teams table (UPDATED for bye team support)
CREATE TABLE teams (
    id SERIAL PRIMARY KEY,
    round_id INTEGER REFERENCES rounds(id) ON DELETE CASCADE,
    team_number INTEGER NOT NULL,
    court INTEGER, -- Made nullable for bye teams
    is_bye_team BOOLEAN DEFAULT FALSE -- New column for bye teams
);

-- Team players junction table
CREATE TABLE team_players (
    id SERIAL PRIMARY KEY,
    team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
    player_id INTEGER REFERENCES players(id) ON DELETE CASCADE
);

-- Matches table
CREATE TABLE matches (
    id SERIAL PRIMARY KEY,
    round_id INTEGER REFERENCES rounds(id) ON DELETE CASCADE,
    team1_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
    team2_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
    court INTEGER NOT NULL,
    team1_game1_score INTEGER,
    team1_game2_score INTEGER,
    team2_game1_score INTEGER,
    team2_game2_score INTEGER,
    is_completed BOOLEAN DEFAULT FALSE
);

-- Score change log.
--
-- Score entry is deliberately open so players enter their own results from a
-- shared link, which means an already-final match can be silently overwritten
-- and two people can submit the same match at once. Every submission is
-- recorded here with the values it replaced, so a disagreement on the day is
-- answerable and an accidental overwrite is traceable.
CREATE TABLE match_score_events (
    id SERIAL PRIMARY KEY,
    match_id INTEGER REFERENCES matches(id) ON DELETE CASCADE,
    tournament_id INTEGER REFERENCES tournaments(id) ON DELETE CASCADE,

    -- What was there before. All NULL for the first submission on a match.
    previous_team1_game1_score INTEGER,
    previous_team1_game2_score INTEGER,
    previous_team2_game1_score INTEGER,
    previous_team2_game2_score INTEGER,
    previous_is_completed BOOLEAN,

    -- What was submitted
    team1_game1_score INTEGER,
    team1_game2_score INTEGER,
    team2_game1_score INTEGER,
    team2_game2_score INTEGER,
    is_completed BOOLEAN,

    -- Who, as far as it can be known. Scoring needs no account, so only a
    -- signed-in director gives a real identity; the rest is advisory.
    changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    -- Snapshot of the name, so the log still reads correctly if the account goes
    changed_by_username VARCHAR(50),
    -- Everyone in the gym shares one public IP, so this rarely separates people.
    -- device_label is an opaque per-browser id the scoring page sends, which
    -- does distinguish phones behind that shared address. Neither is
    -- authenticated: treat both as a hint, not proof.
    client_ip VARCHAR(45),
    device_label VARCHAR(64),

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Create indexes for performance
CREATE INDEX idx_tournaments_status ON tournaments(status);
CREATE INDEX idx_players_tournament ON players(tournament_id);
CREATE INDEX idx_players_point_differential ON players(point_differential);
CREATE INDEX idx_rounds_tournament ON rounds(tournament_id);
CREATE INDEX idx_teams_round ON teams(round_id);
CREATE INDEX idx_teams_bye_team ON teams(is_bye_team); -- New index for bye teams
CREATE INDEX idx_matches_round ON matches(round_id);
CREATE INDEX idx_score_events_tournament ON match_score_events(tournament_id, created_at DESC);
CREATE INDEX idx_score_events_match ON match_score_events(match_id);

-- Add comments for documentation
COMMENT ON COLUMN teams.is_bye_team IS 'Indicates if this team represents players on bye (not playing this round)';
COMMENT ON COLUMN teams.court IS 'Court number for playing teams, NULL for bye teams';
