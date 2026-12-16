#!/usr/bin/env node
/**
 * Team Generator Testing Script
 *
 * Tests the tournament team generation algorithm with various player counts,
 * gender ratios, and tournament settings to ensure robustness.
 *
 * Usage:
 *   node test-team-generator.js
 *
 * Or with custom parameters:
 *   node test-team-generator.js --players 25 --min-gender 5 --courts 3 --matches 4 --min-team-size 5
 *   node test-team-generator.js --players 36 --random-ratio --runs 50 --female-setters-only
 */

const {
  generateAllRounds,
  calculateOptimalStructure,
  resetSpecial37PlayerTracking,
  resetTeammateTracking,
  initializeTeammateTracking
} = require('./utils/teamGenerator');

// Parse command line arguments
function parseArgs() {
  const args = process.argv.slice(2);
  const config = {
    totalPlayers: 25,
    minGenderCount: 5,
    courtsAvailable: 3,
    matchesPerPlayer: 4,
    minPlayersPerTeam: 5,
    verbose: false,
    onlyFailing: false,
    femaleSettersOnly: false,
    randomRatio: false,
    runs: 20
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--players':
        config.totalPlayers = parseInt(args[++i]);
        break;
      case '--min-gender':
        config.minGenderCount = parseInt(args[++i]);
        break;
      case '--courts':
        config.courtsAvailable = parseInt(args[++i]);
        break;
      case '--matches':
        config.matchesPerPlayer = parseInt(args[++i]);
        break;
      case '--min-team-size':
        config.minPlayersPerTeam = parseInt(args[++i]);
        break;
      case '--verbose':
      case '-v':
        config.verbose = true;
        break;
      case '--only-failing':
        config.onlyFailing = true;
        break;
      case '--female-setters-only':
        config.femaleSettersOnly = true;
        break;
      case '--random-ratio':
        config.randomRatio = true;
        break;
      case '--runs':
        config.runs = parseInt(args[++i]);
        break;
      case '--help':
      case '-h':
        console.log(`
Team Generator Testing Script

Usage: node test-team-generator.js [options]

Options:
  --players <n>        Total number of players (default: 25)
  --min-gender <n>     Minimum count for either gender (default: 5)
  --courts <n>         Number of courts available (default: 3)
  --matches <n>        Matches per player (default: 4)
  --min-team-size <n>  Minimum players per team (default: 5)
  --verbose, -v        Show detailed output for each test
  --only-failing       Only show tests that fail
  --female-setters-only  Never mark men as setters
  --random-ratio       Instead of sweeping every gender ratio, give each run a
                       random male share between 33% and 67%
  --runs <n>           Number of runs with --random-ratio (default: 20)
  --bye-pins           Run the chosen-bye-round scenarios instead (uses --runs,
                       default 20 per scenario)
  --help, -h           Show this help message

Examples:
  # Test 30 players with min 6 of either gender, 4 courts
  node test-team-generator.js --players 30 --min-gender 6 --courts 4

  # Test with verbose output
  node test-team-generator.js --players 25 --verbose

  # Only show failures
  node test-team-generator.js --players 37 --only-failing

  # 50 random rosters of 36 with realistic gender mixes and female-only setters
  node test-team-generator.js --players 36 --random-ratio --runs 50 --female-setters-only
        `);
        process.exit(0);
    }
  }

  return config;
}

// Generate mock players with specified gender distribution
function generatePlayers(totalPlayers, maleCount, { femaleSettersOnly = false } = {}) {
  const players = [];
  const femaleCount = totalPlayers - maleCount;

  // Skill level distribution (approximate realistic tournament)
  const skillLevels = ['A', 'BB', 'B'];
  const skillDistribution = [0.25, 0.45, 0.30]; // 25% A, 45% BB, 30% B

  let playerId = 1;

  // Generate male players
  for (let i = 0; i < maleCount; i++) {
    const rand = Math.random();
    let skillLevel;
    if (rand < skillDistribution[0]) {
      skillLevel = 'A';
    } else if (rand < skillDistribution[0] + skillDistribution[1]) {
      skillLevel = 'BB';
    } else {
      skillLevel = 'B';
    }

    players.push({
      id: playerId++,
      name: `Male${i + 1}`,
      gender: 'male',
      skill_level: skillLevel,
      is_setter: !femaleSettersOnly && Math.random() < 0.15 // ~15% are setters
    });
  }

  // Generate female players
  for (let i = 0; i < femaleCount; i++) {
    const rand = Math.random();
    let skillLevel;
    if (rand < skillDistribution[0]) {
      skillLevel = 'A';
    } else if (rand < skillDistribution[0] + skillDistribution[1]) {
      skillLevel = 'BB';
    } else {
      skillLevel = 'B';
    }

    players.push({
      id: playerId++,
      name: `Female${i + 1}`,
      gender: 'female',
      skill_level: skillLevel,
      is_setter: Math.random() < 0.15 // ~15% are setters
    });
  }

  return players;
}

// Validate generated tournament
function validateTournament(players, result, settings) {
  const errors = [];
  const warnings = [];

  if (!result || !result.rounds) {
    errors.push('Generation failed - no rounds generated');
    return { errors, warnings, valid: false };
  }

  const { rounds, validation } = result;

  // Check each player played correct number of matches
  const playerMatchCount = {};
  players.forEach(p => playerMatchCount[p.id] = 0);

  rounds.forEach((round, roundIdx) => {
    round.matches.forEach(match => {
      match.team1.players.forEach(player => playerMatchCount[player.id]++);
      match.team2.players.forEach(player => playerMatchCount[player.id]++);
    });
  });

  players.forEach(player => {
    const actual = playerMatchCount[player.id];
    if (actual !== settings.matchesPerPlayer) {
      errors.push(`${player.name} played ${actual}/${settings.matchesPerPlayer} matches`);
    }
  });

  // Check team sizes
  rounds.forEach((round, roundIdx) => {
    round.teams.forEach((team, teamIdx) => {
      if (!team.is_bye_team) {
        if (team.players.length < settings.minPlayersPerTeam) {
          errors.push(`Round ${roundIdx + 1}, Team ${teamIdx + 1}: Only ${team.players.length} players (min: ${settings.minPlayersPerTeam})`);
        }
        if (team.players.length > 7) {
          errors.push(`Round ${roundIdx + 1}, Team ${teamIdx + 1}: ${team.players.length} players (max: 7)`);
        }
      }
    });
  });

  // Report validation results from generator
  if (validation && validation.violations && validation.violations.length > 0) {
    validation.violations.forEach(v => {
      if (v.severity === 'error') {
        errors.push(`Constraint violation: ${v.message}`);
      } else {
        warnings.push(`Constraint warning: ${v.message}`);
      }
    });
  }

  return {
    errors,
    warnings,
    valid: errors.length === 0,
    totalRounds: rounds.length
  };
}

// Suppress console.log during generation (unless verbose mode)
function suppressConsoleLogs() {
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  const logs = [];

  console.log = (...args) => {
    logs.push({ type: 'log', args });
  };

  console.error = (...args) => {
    logs.push({ type: 'error', args });
  };

  console.warn = (...args) => {
    logs.push({ type: 'warn', args });
  };

  return {
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
      console.warn = originalWarn;
    },
    logs
  };
}

// Run a single test configuration
function runTest(totalPlayers, maleCount, settings, verbose = false) {
  const femaleCount = totalPlayers - maleCount;
  const players = generatePlayers(totalPlayers, maleCount, { femaleSettersOnly: settings.femaleSettersOnly });

  const testSettings = {
    courtsAvailable: settings.courtsAvailable,
    minPlayersPerTeam: settings.minPlayersPerTeam,
    matchesPerPlayer: settings.matchesPerPlayer
  };

  let result;
  let error = null;
  let generationTime;
  let consoleSuppressor;

  try {
    if (!verbose) {
      consoleSuppressor = suppressConsoleLogs();
    }

    // Reset global tracking state
    resetSpecial37PlayerTracking();
    resetTeammateTracking();

    const startTime = Date.now();
    result = generateAllRounds(players, testSettings);
    generationTime = Date.now() - startTime;

    if (!verbose && consoleSuppressor) {
      consoleSuppressor.restore();
    }
  } catch (err) {
    if (!verbose && consoleSuppressor) {
      consoleSuppressor.restore();
    }
    error = err;
    generationTime = 0;
  }

  const validation = error
    ? { valid: false, errors: [error.message], warnings: [], totalRounds: 0 }
    : validateTournament(players, result, testSettings);

  return {
    maleCount,
    femaleCount,
    totalPlayers,
    success: !error && validation.valid,
    error: error ? error.message : null,
    validation,
    generationTime,
    consoleLogs: consoleSuppressor ? consoleSuppressor.logs : null
  };
}

// Run comprehensive test suite
function runTestSuite(config) {
  const { totalPlayers, minGenderCount, courtsAvailable, matchesPerPlayer, minPlayersPerTeam, verbose, onlyFailing,
    femaleSettersOnly = false, randomRatio = false, runs = 20 } = config;

  console.log('╔════════════════════════════════════════════════════════════════╗');
  console.log('║        Team Generator Comprehensive Testing Suite             ║');
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  console.log('Test Configuration:');
  console.log(`  Total Players:       ${totalPlayers}`);
  console.log(`  Min Gender Count:    ${minGenderCount}`);
  console.log(`  Courts Available:    ${courtsAvailable}`);
  console.log(`  Matches Per Player:  ${matchesPerPlayer}`);
  console.log(`  Min Team Size:       ${minPlayersPerTeam}`);
  console.log(`  Setters:             ${femaleSettersOnly ? 'female only' : 'male and female'}`);
  console.log('');

  const maleCounts = [];
  if (randomRatio) {
    // Neither gender below a third of the roster
    const lowest = Math.ceil(totalPlayers * 0.33);
    const highest = Math.floor(totalPlayers * 0.67);
    for (let i = 0; i < runs; i++) {
      maleCounts.push(lowest + Math.floor(Math.random() * (highest - lowest + 1)));
    }
    console.log(`Testing ${runs} random gender ratios (${lowest}M-${totalPlayers - lowest}F to ${highest}M-${totalPlayers - highest}F)\n`);
  } else {
    for (let maleCount = minGenderCount; maleCount <= totalPlayers - minGenderCount; maleCount++) {
      maleCounts.push(maleCount);
    }
    console.log(`Testing ${maleCounts.length} gender ratio combinations (${minGenderCount}M-${totalPlayers - minGenderCount}F to ${totalPlayers - minGenderCount}M-${minGenderCount}F)\n`);
  }
  const testCount = maleCounts.length;

  const results = [];
  const settings = { courtsAvailable, matchesPerPlayer, minPlayersPerTeam, femaleSettersOnly };

  // Progress bar
  const progressBarWidth = 50;
  let testsCompleted = 0;

  for (const maleCount of maleCounts) {
    const result = runTest(totalPlayers, maleCount, settings, verbose);
    results.push(result);

    testsCompleted++;

    // Update progress bar (unless verbose)
    if (!verbose) {
      const progress = testsCompleted / testCount;
      const filled = Math.floor(progress * progressBarWidth);
      const bar = '█'.repeat(filled) + '░'.repeat(progressBarWidth - filled);
      process.stdout.write(`\r[${bar}] ${testsCompleted}/${testCount} tests`);
    }
  }

  if (!verbose) {
    console.log('\n'); // New line after progress bar
  }

  // Print results
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('                        TEST RESULTS                            ');
  console.log('═══════════════════════════════════════════════════════════════\n');

  const successCount = results.filter(r => r.success).length;
  const failureCount = results.length - successCount;

  results.forEach(result => {
    const { maleCount, femaleCount, success, error, validation, generationTime } = result;
    const status = success ? '✅ PASS' : '❌ FAIL';
    const ratio = `${maleCount}M / ${femaleCount}F`;

    // Skip successful tests if only showing failures
    if (onlyFailing && success) {
      return;
    }

    console.log(`${status} | ${ratio.padEnd(12)} | ${generationTime}ms`);

    if (!success) {
      if (error) {
        console.log(`       Error: ${error}`);
      }
      if (validation.errors.length > 0) {
        validation.errors.forEach(err => {
          console.log(`       • ${err}`);
        });
      }
    }

    if (validation.warnings.length > 0 && !onlyFailing) {
      validation.warnings.forEach(warn => {
        console.log(`       ⚠ ${warn}`);
      });
    }

    if (verbose && result.consoleLogs) {
      console.log('\n       --- Generator Output ---');
      result.consoleLogs.forEach(log => {
        console.log(`       ${log.type}:`, ...log.args);
      });
      console.log('       --- End Output ---\n');
    }
  });

  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('                          SUMMARY                               ');
  console.log('═══════════════════════════════════════════════════════════════\n');

  console.log(`Total Tests:     ${results.length}`);
  console.log(`Passed:          ${successCount} (${((successCount / results.length) * 100).toFixed(1)}%)`);
  console.log(`Failed:          ${failureCount} (${((failureCount / results.length) * 100).toFixed(1)}%)`);

  if (successCount > 0) {
    const avgTime = results.filter(r => r.success).reduce((sum, r) => sum + r.generationTime, 0) / successCount;
    console.log(`Avg Gen Time:    ${avgTime.toFixed(0)}ms (successful tests only)`);
  }

  console.log('');

  if (failureCount === 0) {
    console.log('🎉 All tests passed! The team generator handles all gender ratios successfully.\n');
  } else {
    console.log('⚠️  Some tests failed. Review the failed configurations above.\n');
    console.log('Consider running with --verbose flag on failing configurations for detailed output.\n');
  }

  // Return summary for programmatic use
  return {
    totalTests: results.length,
    passed: successCount,
    failed: failureCount,
    results
  };
}

// Additional function: Test multiple configurations
function runMultipleConfigurations() {
  console.log('Running multiple configuration tests...\n');

  const configurations = [
    { totalPlayers: 25, minGenderCount: 5, courts: 3, matches: 4, minTeam: 5 },
    { totalPlayers: 30, minGenderCount: 6, courts: 3, matches: 4, minTeam: 5 },
    { totalPlayers: 37, minGenderCount: 7, courts: 3, matches: 4, minTeam: 5 },
    { totalPlayers: 40, minGenderCount: 8, courts: 4, matches: 4, minTeam: 5 },
  ];

  const allResults = [];

  configurations.forEach((cfg, idx) => {
    console.log(`\n${'='.repeat(70)}`);
    console.log(`Configuration ${idx + 1}/${configurations.length}`);
    console.log(`${'='.repeat(70)}\n`);

    const result = runTestSuite({
      totalPlayers: cfg.totalPlayers,
      minGenderCount: cfg.minGenderCount,
      courtsAvailable: cfg.courts,
      matchesPerPlayer: cfg.matches,
      minPlayersPerTeam: cfg.minTeam,
      verbose: false,
      onlyFailing: true
    });

    allResults.push({ config: cfg, result });
  });

  console.log('\n╔════════════════════════════════════════════════════════════════╗');
  console.log('║                  MULTI-CONFIGURATION SUMMARY                   ║');
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  allResults.forEach(({ config, result }, idx) => {
    const status = result.failed === 0 ? '✅' : '❌';
    console.log(`${status} Config ${idx + 1}: ${config.totalPlayers} players, ${config.courts} courts - ${result.passed}/${result.totalTests} passed`);
  });

  console.log('');
}

// ---------------------------------------------------------------------------
// Chosen bye rounds (players.preferred_bye_round)
//
// Each scenario builds a roster, pins some players to bye rounds, generates,
// and checks that every honoured pin sat out its round, that everyone still
// played exactly matchesPerPlayer, and that the expected warnings came back.
// ---------------------------------------------------------------------------

function quietly(fn) {
  const suppressor = suppressConsoleLogs();
  try {
    return fn();
  } finally {
    suppressor.restore();
  }
}

function byeSlotsFor(playerCount, settings) {
  const structure = quietly(() => calculateOptimalStructure(playerCount, settings));
  return structure.flexibleRounds.map(r => playerCount - r.playersPlaying);
}

function onByeInRound(result, playerId, roundIndex) {
  const round = result.rounds[roundIndex];
  return round.matches.every(m =>
    !m.team1.players.some(p => p.id === playerId) &&
    !m.team2.players.some(p => p.id === playerId)
  );
}

const byePinScenarios = [
  {
    name: '45 players: one pin in every round',
    players: 45, males: 20,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: (players, slots) => slots.map((_, i) => ({ player: players[i * 3], round: i + 1 })),
    expectHonoured: pins => pins.length,
    expectWarning: null
  },
  {
    name: '45 players: round 1 over-subscribed by 2',
    players: 45, males: 20,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: (players, slots) => players.slice(0, slots[0] + 2).map(p => ({ player: p, round: 1 })),
    expectHonoured: (pins, slots) => slots[0],
    expectWarning: /bye spot\(s\) and they were taken/
  },
  {
    name: '45 players: pin past the last round is ignored',
    players: 45, males: 20,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: (players, slots) => [{ player: players[0], round: slots.length + 2 }, { player: players[1], round: 2 }],
    expectHonoured: () => 1,
    expectWarning: /past the last round/
  },
  {
    name: '37 players: no byes, pins ignored',
    players: 37, males: 17,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: players => [{ player: players[0], round: 1 }],
    expectHonoured: () => 0,
    expectWarning: /no byes/
  },
  {
    name: '40 players: two female setters pinned to round 1',
    players: 40, males: 18, femaleSettersOnly: true,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: players => players.filter(p => p.gender === 'female' && p.is_setter).slice(0, 2).map(p => ({ player: p, round: 1 })),
    expectHonoured: pins => pins.length,
    expectWarning: null
  },
  {
    name: '45 players, 7 men: three men pinned to round 2',
    players: 45, males: 7,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: players => players.filter(p => p.gender === 'male').slice(0, 3).map(p => ({ player: p, round: 2 })),
    expectHonoured: pins => pins.length,
    expectWarning: /men on bye by your choice/
  },
  {
    name: '45 players: late arrival (round 1) plus legacy final-round bye',
    players: 45, males: 20,
    settings: { courtsAvailable: 3, minPlayersPerTeam: 5, matchesPerPlayer: 4 },
    pin: players => [{ player: players[5], round: 1 }],
    finalByeIndex: 10,
    expectHonoured: pins => pins.length + 1,
    expectWarning: null
  }
];

function runByePinScenarios(runs = 20) {
  console.log('Chosen bye round scenarios\n');
  let failures = 0;

  byePinScenarios.forEach(scenario => {
    let passed = 0;
    const problems = new Set();
    const seenWarnings = new Set();

    for (let run = 0; run < runs; run++) {
      const players = generatePlayers(scenario.players, scenario.males, { femaleSettersOnly: scenario.femaleSettersOnly });
      const slots = byeSlotsFor(players.length, scenario.settings);
      const requested = scenario.pin(players, slots);
      requested.forEach(({ player, round }) => { player.preferred_bye_round = round; });

      const settings = { ...scenario.settings };
      const finalByePlayer = scenario.finalByeIndex != null ? players[scenario.finalByeIndex] : null;
      if (finalByePlayer) settings.finalByePlayerName = finalByePlayer.name;

      let result;
      try {
        resetSpecial37PlayerTracking();
        resetTeammateTracking();
        result = quietly(() => generateAllRounds(players, settings));
      } catch (error) {
        problems.add(`threw: ${error.message}`);
        continue;
      }

      const runProblems = [];
      const validation = validateTournament(players, result, settings);
      validation.errors.forEach(e => runProblems.push(e));

      const wanted = [...requested];
      if (finalByePlayer) wanted.push({ player: finalByePlayer, round: result.rounds.length });
      const honoured = wanted.filter(({ player, round }) =>
        round >= 1 && round <= result.rounds.length && onByeInRound(result, player.id, round - 1)
      ).length;
      const expected = scenario.expectHonoured(requested, slots);
      if (honoured !== expected) runProblems.push(`honoured ${honoured} pin(s), expected ${expected}`);

      const warnings = result.byeWarnings || [];
      warnings.forEach(w => seenWarnings.add(w.replace(/\b(Male|Female)\d+\b/g, '<name>')));
      if (scenario.expectWarning && !warnings.some(w => scenario.expectWarning.test(w))) {
        runProblems.push(`missing warning ${scenario.expectWarning}`);
      }

      if (runProblems.length === 0) passed++;
      else runProblems.forEach(p => problems.add(p));
    }

    const ok = passed === runs;
    if (!ok) failures++;
    console.log(`${ok ? '✅' : '❌'} ${scenario.name}: ${passed}/${runs}`);
    problems.forEach(p => console.log(`     ${p}`));
    seenWarnings.forEach(w => console.log(`     warning seen: ${w}`));
  });

  console.log(failures === 0 ? '\nAll scenarios passed' : `\n${failures} scenario(s) failed`);
  if (failures > 0) process.exitCode = 1;
}

// Main execution
if (require.main === module) {
  const config = parseArgs();

  // Check if user wants to run multiple configurations
  if (process.argv.includes('--bye-pins')) {
    runByePinScenarios(config.runs);
  } else if (process.argv.includes('--multi')) {
    runMultipleConfigurations();
  } else {
    runTestSuite(config);
  }
}

module.exports = {
  generatePlayers,
  runTest,
  runTestSuite
};
