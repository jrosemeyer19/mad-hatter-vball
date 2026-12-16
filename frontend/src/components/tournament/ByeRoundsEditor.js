import React, { useEffect, useState } from 'react';
import axios from 'axios';

// Chosen bye rounds, for the start and re-generate dialogs.
//
// Meant for the one or two players who arrive late (round 1) or have to step
// away mid-event. Everyone not listed here is automatic. The server decides
// what actually fits once it knows the round count, so the warnings shown here
// come from a live preview rather than being guessed in the browser.

// { [playerId]: round } for every player who already has a saved bye round
export function initialByePins(players) {
  const pins = {};
  players.forEach(p => {
    if (p.preferred_bye_round != null) pins[p.id] = p.preferred_bye_round;
  });
  return pins;
}

// What /start and /regenerate take: every player whose saved bye round the
// dialog changed, including ones cleared back to automatic (null)
export function byePinsPayload(players, pins) {
  const payload = {};
  players.forEach(p => {
    const saved = p.preferred_bye_round ?? null;
    const chosen = pins[p.id] ?? null;
    if (saved !== chosen) payload[p.id] = chosen;
  });
  return payload;
}

function ByeRoundsEditor({ tournamentId, players, pins, onChange }) {
  const [preview, setPreview] = useState(null);

  const payloadKey = JSON.stringify(byePinsPayload(players, pins));

  useEffect(() => {
    let cancelled = false;
    // Short debounce: changing a round fires one request, not one per keypress
    const timer = setTimeout(async () => {
      try {
        const response = await axios.get(`/api/tournaments/${tournamentId}/structure-preview`, {
          params: { byePins: payloadKey }
        });
        if (!cancelled) setPreview(response.data);
      } catch (error) {
        // The editor still works without the preview, just with less guidance
        if (!cancelled) setPreview(null);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tournamentId, payloadKey]);

  const pinnedPlayers = players
    .filter(p => pins[p.id] != null)
    .sort((a, b) => a.name.localeCompare(b.name));
  const unpinnedPlayers = players
    .filter(p => pins[p.id] == null && !p.is_withdrawn)
    .sort((a, b) => a.name.localeCompare(b.name));

  const roundCount = preview?.available ? preview.rounds : null;
  const hasByes = preview?.available ? preview.byeSlots.some(slots => slots > 0) : true;

  const setPin = (playerId, round) => {
    const next = { ...pins };
    if (round == null) delete next[playerId];
    else next[playerId] = round;
    onChange(next);
  };

  const roundOptions = current => {
    const count = roundCount || Math.max(current || 1, 6);
    const options = [];
    for (let n = 1; n <= count; n++) {
      const slots = preview?.available ? preview.byeSlots[n - 1] : null;
      const detail = slots == null ? '' : slots > 0 ? ` (${slots} bye spot${slots === 1 ? '' : 's'})` : ' (no byes)';
      options.push(<option key={n} value={n}>Round {n}{detail}</option>);
    }
    // Keep a stale choice visible rather than silently showing another round
    if (current && current > count) {
      options.push(<option key={current} value={current}>Round {current} (doesn't exist)</option>);
    }
    return options;
  };

  return (
    <div className="form-group">
      <label className="field-label" htmlFor="bye-round-add">
        Bye rounds (optional)
      </label>
      <p className="field-hint" style={{ marginTop: 0 }}>
        For someone arriving late (round 1) or stepping away mid-event. Everyone else is automatic.
        {roundCount ? ` This roster plays ${roundCount} rounds.` : ''}
      </p>

      {!hasByes && (
        <div className="warn-message mt-1">
          Everyone plays every round in this tournament, so there are no byes to choose.
        </div>
      )}

      {pinnedPlayers.map(player => (
        <div key={player.id} style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginTop: '0.5rem' }}>
          <span style={{ flex: 1 }}>{player.name}</span>
          <select
            aria-label={`Bye round for ${player.name}`}
            value={pins[player.id]}
            onChange={e => setPin(player.id, Number(e.target.value))}
            style={{ flex: 1 }}
          >
            {roundOptions(pins[player.id])}
          </select>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ padding: '0.25rem 0.5rem', fontSize: '0.8rem' }}
            onClick={() => setPin(player.id, null)}
          >
            Auto
          </button>
        </div>
      ))}

      {hasByes && unpinnedPlayers.length > 0 && (
        <select
          id="bye-round-add"
          value=""
          onChange={e => e.target.value && setPin(Number(e.target.value), 1)}
          style={{ width: '100%', marginTop: '0.5rem' }}
        >
          <option value="">Choose a bye round for…</option>
          {unpinnedPlayers.map(player => (
            <option key={player.id} value={player.id}>{player.name}</option>
          ))}
        </select>
      )}

      {hasByes && preview?.byeWarnings?.length > 0 && (
        <div className="warn-message mt-1">
          {preview.byeWarnings.map(w => <div key={w}>{w}</div>)}
        </div>
      )}
    </div>
  );
}

export default ByeRoundsEditor;
