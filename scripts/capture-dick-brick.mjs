// Dick Brick of the Week capture.
//   capture  - on Monday, within 30 minutes of the first MNF kickoff, record ESPN live projected totals.
//   finalize - once ESPN marks the week final, turn a captured snapshot into a verified award.
//   preliminary - Monday 11:30am Eastern: record live projections as a preview; never used for the award.
//   verify   - confirm ESPN access and that live projections are present.
//   finalize-wait - retry finalize every 15 minutes until ESPN marks the week final.
//   finalize-pending - print yes if a captured week still awaits final scores.
//   auto     - capture, then check for a missed capture, then finalize.
// Nothing here estimates or back-fills a probability. Missing data is an error, not a guess.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ledgerPath = resolve(root, 'data/dick-bricks.json');
const snapshotsPath = resolve(root, 'data/dick-brick-snapshots.json');
const preliminaryPath = resolve(root, 'data/dick-brick-preliminary.json');
const leaguePath = resolve(root, 'data/espn-2026.json');
const leagueId = process.env.ESPN_LEAGUE_ID || '791101930';
const season = Number(process.env.ESPN_SEASON || 2026);
const CAPTURE_WINDOW_MINUTES = 30;
const nyFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit' });

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}
async function writeJson(path, value) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, `${JSON.stringify(value, null, 2)}\n`); }
const nyParts = date => Object.fromEntries(nyFormatter.formatToParts(date).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));

async function fetchJson(url, authenticated = false) {
  const headers = { Accept: 'application/json, text/plain, */*' };
  if (authenticated) {
    headers.Referer = 'https://fantasy.espn.com/';
    headers['User-Agent'] = 'Mozilla/5.0 (compatible; FishTankLeagueHub/1.0)';
    headers.Cookie = `espn_s2=${process.env.ESPN_S2}; SWID=${process.env.ESPN_SWID}`;
  }
  const response = await fetch(url, { headers });
  const body = await response.text();
  const host = new URL(url).hostname;
  if (!response.ok) throw new Error(`${response.status} from ${host}`);
  if (!body.trim()) throw new Error(`${host} returned an empty response. Refresh the ESPN_S2 and ESPN_SWID repository secrets.`);
  try { return JSON.parse(body); }
  catch { throw new Error(`${host} returned a non-JSON response. Refresh the ESPN_S2 and ESPN_SWID repository secrets.`); }
}

// With a full week to play, a 12-point live projection edge is roughly a 73% win chance.
// The spread shrinks with the starters still to play on both sides:
// 12 × √(starters left ÷ starters in both lineups). With nobody left the result is decided.
export function projectedWinProbability(teamProjection, opponentProjection, remaining = null) {
  const difference = Number(teamProjection) - Number(opponentProjection);
  let scale = 12;
  if (remaining) {
    if (remaining.left <= 0) return difference > 0 ? 100 : difference < 0 ? 0 : 50;
    scale = 12 * Math.sqrt(remaining.left / remaining.starters);
  }
  const probability = Math.round((100 / (1 + Math.exp(-difference / scale))) * 10) / 10;
  // An undecided game never rounds to a certainty.
  return remaining ? Math.min(99.9, Math.max(0.1, probability)) : probability;
}

// Starters whose NFL game has not finished, per fantasy team, from ESPN rosters and the NFL scoreboard.
// Missing roster or schedule data is an error: without it the spread cannot be sized.
export function startersLeft(schedule, unfinishedProTeams) {
  const counts = new Map();
  for (const matchup of schedule) for (const side of [matchup.home, matchup.away]) {
    const entries = side.rosterForCurrentScoringPeriod?.entries;
    if (!Array.isArray(entries) || !entries.length) throw new Error(`ESPN returned no roster for team ${side.teamId}; refusing to record a probability.`);
    const starters = entries.filter(entry => ![20, 21].includes(entry.lineupSlotId));
    const left = starters.filter(entry => unfinishedProTeams.has(String(entry.playerPoolEntry?.player?.proTeamId))).length;
    counts.set(Number(side.teamId), { starters: starters.length, left });
  }
  return counts;
}

async function remainingContext(week) {
  const query = new URLSearchParams({ scoringPeriodId: String(week), matchupPeriodId: String(week) });
  for (const view of ['mMatchupScore', 'mBoxscore']) query.append('view', view);
  const payload = await fetchJson(`https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}/segments/0/leagues/${leagueId}?${query}`, true);
  const nfl = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${season}&seasontype=2&week=${week}&limit=1000`);
  if (!(nfl.events || []).length) throw new Error(`NFL scoreboard returned no Week ${week} games`);
  const unfinished = new Set((nfl.events || [])
    .filter(event => !(event.status?.type?.completed ?? event.competitions?.[0]?.status?.type?.completed))
    .flatMap(event => (event.competitions?.[0]?.competitors || []).map(c => String(c.team?.id))));
  return startersLeft(weekSchedule(payload, week), unfinished);
}

// Names come from the site's own ESPN feed so the award matches the rest of the hub.
export function teamDirectory(league) {
  const directory = new Map();
  for (const game of league.games || []) {
    if (game.aTeamId != null) directory.set(Number(game.aTeamId), { managerId: game.a, manager: game.al, team: String(game.at).trim() });
    if (game.bTeamId != null) directory.set(Number(game.bTeamId), { managerId: game.b, manager: game.bl, team: String(game.bt).trim() });
  }
  return directory;
}

export function projectedSide(side, opponent, directory, left = null) {
  const details = directory.get(Number(side.teamId));
  if (!details || !details.manager || !details.team) throw new Error(`ESPN team ${side.teamId} is not in data/espn-2026.json; run the ESPN sync first.`);
  const projectedPoints = side.totalProjectedPointsLive;
  const opponentProjected = opponent.totalProjectedPointsLive;
  if (!Number.isFinite(projectedPoints) || !Number.isFinite(opponentProjected)) {
    throw new Error(`ESPN did not return live projected totals for team ${side.teamId}; refusing to record a probability.`);
  }
  let remaining = null;
  if (left) {
    const mine = left.get(Number(side.teamId)), theirs = left.get(Number(opponent.teamId));
    if (!mine || !theirs) throw new Error(`No starters-left count for team ${side.teamId} or ${opponent.teamId}; refusing to record a probability.`);
    remaining = { left: mine.left + theirs.left, starters: mine.starters + theirs.starters };
  }
  return { teamId: Number(side.teamId), ...details, projectedPoints, pointsAtCapture: Number(side.totalPointsLive ?? side.totalPoints ?? 0),
    ...(left ? { startersLeft: left.get(Number(side.teamId)).left } : {}),
    winProbability: projectedWinProbability(projectedPoints, opponentProjected, remaining) };
}

export function awardCandidate(snapshot, finalSchedule) {
  const finalById = new Map(finalSchedule.map(matchup => [matchup.id, matchup]));
  const candidates = [];
  for (const matchup of snapshot.matchups) {
    const final = finalById.get(matchup.id);
    if (!final || !['HOME', 'AWAY'].includes(final.winner)) return null;
    const homeWon = final.winner === 'HOME';
    const loser = homeWon ? matchup.away : matchup.home;
    const winner = homeWon ? matchup.home : matchup.away;
    const loserFinal = homeWon ? final.away : final.home;
    const winnerFinal = homeWon ? final.home : final.away;
    candidates.push({ ...loser, opponent: winner.team, opponentManager: winner.manager, finalScore: `${Number(loserFinal.totalPoints).toFixed(2)}–${Number(winnerFinal.totalPoints).toFixed(2)}` });
  }
  if (!candidates.length) return null;
  return candidates.sort((a, b) => b.winProbability - a.winProbability || b.projectedPoints - a.projectedPoints || a.manager.localeCompare(b.manager))[0];
}

async function firstMondayKickoff(now) {
  const date = nyParts(now);
  if (date.weekday !== 'Monday') return null;
  const games = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${date.year}${date.month}${date.day}&limit=1000`);
  return (games.events || []).map(event => new Date(event.date)).filter(value => Number.isFinite(value.valueOf())).sort((a, b) => a - b)[0] || null;
}

async function leagueScoreboard() {
  const query = new URLSearchParams();
  for (const view of ['mMatchupScore', 'mScoreboard', 'mStatus']) query.append('view', view);
  const payload = await fetchJson(`https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}/segments/0/leagues/${leagueId}?${query}`, true);
  const week = Number(payload.status?.currentMatchupPeriod || payload.scoringPeriodId);
  if (!Number.isInteger(week) || week < 1) throw new Error('ESPN did not return a current matchup period');
  return { week, payload };
}
const weekSchedule = (payload, week) => (payload.schedule || []).filter(matchup => matchup.matchupPeriodId === week && matchup.home && matchup.away);

async function capture(now) {
  const kickoff = await firstMondayKickoff(now);
  if (!kickoff) return 'No Monday Night Football kickoff today.';
  const minutes = (kickoff - now) / 60000;
  if (minutes > CAPTURE_WINDOW_MINUTES) return `Capture window not open yet (${minutes.toFixed(1)} minutes to kickoff).`;
  const { week, payload } = await leagueScoreboard();
  const snapshots = await readJson(snapshotsPath, { snapshots: [] });
  if (snapshots.snapshots.some(row => row.season === season && row.week === week)) return `Week ${week} already captured.`;
  if (minutes <= 0) {
    throw new Error(`Missed the Week ${week} capture: first MNF kickoff was ${(-minutes).toFixed(1)} minutes ago and no snapshot exists. Week ${week} must be recorded as a manual award.`);
  }
  const directory = teamDirectory(await readJson(leaguePath));
  const schedule = weekSchedule(payload, week);
  if (!schedule.length) throw new Error(`ESPN returned no Week ${week} matchups`);
  const left = await remainingContext(week);
  const matchups = schedule.map(matchup => ({
    id: matchup.id,
    home: projectedSide(matchup.home, matchup.away, directory, left),
    away: projectedSide(matchup.away, matchup.home, directory, left)
  }));
  snapshots.snapshots.push({ season, week, capturedAt: now.toISOString(), firstMnfKickoff: kickoff.toISOString(), minutesBeforeKickoff: Math.round(minutes * 10) / 10, matchups });
  snapshots.snapshots.sort((a, b) => a.season - b.season || a.week - b.week);
  await writeJson(snapshotsPath, snapshots);
  return `Captured Week ${week} ${minutes.toFixed(1)} minutes before kickoff.`;
}

// GitHub drops scheduled runs or starts them hours late (Week 3's arrived four hours late,
// after kickoff), so a run started early waits inside the job for the capture window instead
// of relying on a cron firing inside it. It aims for 20 minutes before kickoff and retries
// every 2 minutes until kickoff if ESPN errors. A job can only live about six hours, so a run
// that starts earlier than that sleeps five hours and then starts its own replacement.
const sleep = minutes => new Promise(done => setTimeout(done, minutes * 60000));
const RELAY_AFTER_MINUTES = 300;
async function relayWait(mode = 'wait') {
  const repository = process.env.GITHUB_REPOSITORY, token = process.env.GH_TOKEN;
  if (!repository || !token) throw new Error('Cannot relay the wait: GITHUB_REPOSITORY and GH_TOKEN are required.');
  const response = await fetch(`https://api.github.com/repos/${repository}/actions/workflows/capture-dick-brick.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    body: JSON.stringify({ ref: 'main', inputs: { mode } })
  });
  if (!response.ok) throw new Error(`Could not start the next ${mode} run: ${response.status} ${await response.text()}`);
}
async function waitAndCapture() {
  const kickoff = await firstMondayKickoff(new Date());
  if (!kickoff) return 'No Monday Night Football kickoff today.';
  const wait = (kickoff - Date.now()) / 60000 - 20;
  if (wait > RELAY_AFTER_MINUTES) {
    const { week } = await leagueScoreboard();
    const snapshots = await readJson(snapshotsPath, { snapshots: [] });
    if (snapshots.snapshots.some(row => row.season === season && row.week === week)) return `Week ${week} already captured.`;
    console.log(`Capture window is ${wait.toFixed(1)} minutes away (kickoff ${kickoff.toISOString()}); sleeping ${RELAY_AFTER_MINUTES} minutes, then handing off to a new run.`);
    await sleep(RELAY_AFTER_MINUTES);
    await relayWait();
    return 'Handed off to a new wait run.';
  }
  if (wait > 0) { console.log(`Waiting ${wait.toFixed(1)} minutes for the capture window (kickoff ${kickoff.toISOString()}).`); await sleep(wait); }
  for (;;) {
    try { return await capture(new Date()); }
    catch (error) {
      if (kickoff - Date.now() < 3 * 60000) throw error;
      console.log(`Capture attempt failed, retrying in 2 minutes: ${error.message}`);
      await sleep(2);
    }
  }
}

// The preview feeds a 1:00pm Eastern Monday league readout, so it is scheduled from
// 11:30am Eastern with later fallbacks. GitHub cron is UTC and ignores DST, so each
// slot is listed for both offsets and this window check decides which of the pair
// actually records. A slot that arrives late still records before kickoff.
const PRELIMINARY_ET_MINUTES = 0; // Temporary branch only: Dec 21, 2026 manual early capture.
const nyClock = date => {
  const part = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'long', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).filter(entry => entry.type !== 'literal').map(entry => [entry.type, entry.value]));
  return { weekday: part.weekday, day: `${part.year}-${part.month}-${part.day}`, minutes: Number(part.hour) * 60 + Number(part.minute) };
};
export const isPreliminaryWindow = now => {
  const clock = nyClock(now);
  return clock.weekday === 'Monday' && clock.minutes >= PRELIMINARY_ET_MINUTES;
};
// Fresh means recorded inside today's window, not merely some time this week. This is
// what lets the 12:45 fallback re-record when the 12:30 run was dropped or wrote nothing,
// while staying a no-op when 12:30 already produced a preview.
export function preliminaryIsFresh(preview, now, expectedWeek, expectedSeason = season) {
  if (!preview || preview.status !== 'preliminary' || preview.season !== expectedSeason || preview.week !== expectedWeek || !preview.capturedAt) return false;
  const taken = new Date(preview.capturedAt);
  if (!Number.isFinite(taken.valueOf()) || taken > now) return false;
  const recorded = nyClock(taken), current = nyClock(now);
  if (recorded.weekday !== 'Monday' || recorded.day !== current.day || recorded.minutes < PRELIMINARY_ET_MINUTES) return false;
  if (!Array.isArray(preview.matchups) || preview.matchups.length !== 5) return false;
  const ids = new Set(preview.matchups.map(matchup => matchup?.id));
  if (ids.size !== 5 || ![...ids].every(Number.isInteger)) return false;
  const teams = preview.matchups.flatMap(matchup => [matchup.home, matchup.away]);
  return new Set(teams.map(side => side?.teamId)).size === 10 && teams.every(side =>
    side && Number.isInteger(side.teamId) && side.teamId > 0 &&
    typeof side.team === 'string' && side.team.trim().length > 0 &&
    Number.isFinite(side.pointsAtCapture) && Number.isFinite(side.projectedPoints) &&
    Number.isInteger(side.startersLeft) && side.startersLeft >= 0 &&
    Number.isFinite(side.winProbability) && side.winProbability >= 0 && side.winProbability <= 100);
}

async function preliminaryCheck(now) {
  const { week } = await leagueScoreboard();
  const preview = (await readJson(preliminaryPath, { previews: [] })).previews.find(row => row.season === season && row.week === week);
  if (!preliminaryIsFresh(preview, now, week)) throw new Error(`Week ${week} has no fresh, complete preliminary preview from today's window.`);
  return `Verified fresh Week ${week} preliminary: five matchups captured at ${preview.capturedAt}.`;
}

// Monday-morning look at the week's live projections. It is stored apart from the
// capture snapshots, labeled preliminary, and never decides an award. GitHub can start
// a scheduled run hours late, so a scheduled run records the first time it gets to run
// on Monday from 11:30am Eastern until kickoff, and skips once the week has a valid preview.
async function preliminary(now, scheduled) {
  if (scheduled) {
    if (!isPreliminaryWindow(now)) return 'Preliminary run skipped: before 11:30am Eastern on Monday.';
    const kickoff = await firstMondayKickoff(now);
    if (kickoff && now >= kickoff) return 'Preliminary run skipped: Monday Night Football has kicked off.';
  }
  const { week, payload } = await leagueScoreboard();
  if (scheduled) {
    const existing = (await readJson(preliminaryPath, { previews: [] })).previews.find(row => row.season === season && row.week === week);
    if (preliminaryIsFresh(existing, now, week)) return `Preliminary run skipped: Week ${week} already has a preview from today's window.`;
  }
  const schedule = weekSchedule(payload, week);
  if (schedule.length !== 5 || new Set(schedule.map(matchup => matchup.id)).size !== 5) {
    throw new Error(`ESPN returned ${schedule.length} Week ${week} matchups; exactly five distinct matchups are required for a preliminary preview.`);
  }
  const directory = teamDirectory(await readJson(leaguePath));
  const left = await remainingContext(week);
  const matchups = schedule.map(matchup => ({
    id: matchup.id,
    home: projectedSide(matchup.home, matchup.away, directory, left),
    away: projectedSide(matchup.away, matchup.home, directory, left)
  }));
  const previews = await readJson(preliminaryPath, { previews: [] });
  previews.previews = previews.previews.filter(row => !(row.season === season && row.week === week));
  previews.previews.push({ season, week, status: 'preliminary', capturedAt: now.toISOString(), matchups });
  previews.previews.sort((a, b) => a.season - b.season || a.week - b.week);
  await writeJson(preliminaryPath, previews);
  return `Recorded preliminary Week ${week} projections for ${matchups.length} matchups.`;
}

async function finalize() {
  const snapshots = await readJson(snapshotsPath, { snapshots: [] });
  const open = snapshots.snapshots.filter(row => row.season === season && !row.finalizedAt);
  if (!open.length) return 'No captured weeks awaiting final scores.';
  const { payload } = await leagueScoreboard();
  const ledger = await readJson(ledgerPath);
  const messages = [];
  let changed = false;
  for (const snapshot of open) {
    const award = awardCandidate(snapshot, weekSchedule(payload, snapshot.week));
    if (!award) { messages.push(`Week ${snapshot.week} is not final yet.`); continue; }
    // Beginning Week 9 of 2026, a losing team must have had at least a
    // 50.0% official pre-MNF win probability to qualify for the Dick Brick.
    // Older awards remain governed by the rule in force at the time.
    const thresholdApplies = snapshot.season > 2026 || (snapshot.season === 2026 && snapshot.week >= 9);
    if (thresholdApplies && (!Number.isFinite(award.winProbability) || award.winProbability < 50)) {
      ledger.noAwardWeeks ??= [];
      if (!ledger.noAwardWeeks.some(row => row.season === snapshot.season && row.week === snapshot.week)) {
        ledger.noAwardWeeks.push({ season: snapshot.season, week: snapshot.week, reason: 'No losing team had at least a 50.0% win probability immediately before the first Monday kickoff.', highestLosingWinProbability: award.winProbability, capturedAt: snapshot.capturedAt });
      }
      snapshot.finalizedAt = new Date().toISOString();
      snapshot.awardManager = null;
      changed = true;
      messages.push(`Week ${snapshot.week}: no Dick Brick awarded (highest losing probability ${award.winProbability}%).`);
      continue;
    }
    if (!ledger.awards.some(row => row.season === snapshot.season && row.week === snapshot.week)) {
      ledger.awards.push({ season: snapshot.season, week: snapshot.week, status: 'verified', managerId: award.managerId, manager: award.manager, team: award.team, opponent: award.opponent, opponentManager: award.opponentManager, winProbability: award.winProbability, projectedPoints: award.projectedPoints, finalScore: award.finalScore, capturedAt: snapshot.capturedAt });
    }
    snapshot.finalizedAt = new Date().toISOString();
    snapshot.awardManager = award.manager;
    changed = true;
    messages.push(`Week ${snapshot.week} brick: ${award.manager} (${award.winProbability}%).`);
  }
  if (changed) {
    ledger.awards.sort((a, b) => b.season - a.season || b.week - a.week);
    await writeJson(ledgerPath, ledger);
    await writeJson(snapshotsPath, snapshots);
  }
  return { changed, message: messages.join(' ') };
}

// GitHub started none of Week 4's Tuesday finalize crons on time, so finalizing no longer
// depends on cron. Any run that leaves a captured week unfinalized starts a finalize-wait
// run, which pulls main and retries every 15 minutes until ESPN posts final scores, handing
// off to a new run before the six-hour job limit. It gives up 60 hours after the capture.
const FINALIZE_POLL_MINUTES = 15;
const FINALIZE_GIVE_UP_HOURS = 60;
export const awaitingFinal = (snapshots, now = Date.now()) => snapshots.snapshots.filter(row => row.season === season && !row.finalizedAt
  && now - Date.parse(row.capturedAt) < FINALIZE_GIVE_UP_HOURS * 3600000);
async function finalizePending() {
  return awaitingFinal(await readJson(snapshotsPath, { snapshots: [] })).length ? 'yes' : 'no';
}
async function finalizeAndWait() {
  const started = Date.now();
  for (;;) {
    // Another run may have finalized the week since this one checked out main.
    execFileSync('git', ['pull', '--ff-only', '--quiet'], { cwd: root, stdio: 'inherit' });
    const snapshots = await readJson(snapshotsPath, { snapshots: [] });
    if (!awaitingFinal(snapshots).length) {
      const stale = snapshots.snapshots.filter(row => row.season === season && !row.finalizedAt);
      if (stale.length) throw new Error(`Week ${stale.map(row => row.week).join(', ')} still not final ${FINALIZE_GIVE_UP_HOURS} hours after capture; run finalize manually.`);
      return 'No captured weeks awaiting final scores.';
    }
    try {
      const { changed, message } = await finalize();
      if (changed) return message;
      console.log(message);
    } catch (error) { console.log(`Finalize attempt failed: ${error.message}`); }
    if ((Date.now() - started) / 60000 + FINALIZE_POLL_MINUTES > RELAY_AFTER_MINUTES) {
      await relayWait('finalize-wait');
      return 'Handed off to a new finalize-wait run.';
    }
    console.log(`Retrying in ${FINALIZE_POLL_MINUTES} minutes.`);
    await sleep(FINALIZE_POLL_MINUTES);
  }
}

async function verify() {
  const { week, payload } = await leagueScoreboard();
  const schedule = weekSchedule(payload, week);
  if (!schedule.length) throw new Error(`ESPN returned no Week ${week} matchups`);
  const directory = teamDirectory(await readJson(leaguePath));
  const left = await remainingContext(week);
  schedule.forEach(matchup => { projectedSide(matchup.home, matchup.away, directory, left); projectedSide(matchup.away, matchup.home, directory, left); });
  return `Verified ESPN access for Week ${week}: ${schedule.length} matchups with live projections and resolved team names.`;
}

// Retrospective review for a week that was never captured (Week 1). It rebuilds the pre-MNF
// projected total the same way ESPN's live projection works: points already scored by players
// whose games kicked off before MNF, plus ESPN's stored projection for each starter still to play.
// It is labeled retrospective and never becomes a "verified" award.
export function projectedAtKickoff(side, kickoffByProTeam, kickoff, scoringPeriodId) {
  let scored = 0;
  let projectedRemaining = 0;
  const remaining = [];
  const problems = [];
  for (const entry of side.rosterForCurrentScoringPeriod?.entries || []) {
    if ([20, 21].includes(entry.lineupSlotId)) continue; // bench, IR
    const player = entry.playerPoolEntry?.player || {};
    const name = player.fullName || `Player ${player.id}`;
    const playerKickoff = kickoffByProTeam.get(String(player.proTeamId));
    if (!playerKickoff) { problems.push(`${name}: no NFL kickoff found`); continue; }
    if (playerKickoff < kickoff) { scored += Number(entry.playerPoolEntry?.appliedStatTotal ?? 0); continue; }
    const projection = (player.stats || []).find(stat => stat.statSourceId === 1 && stat.statSplitTypeId === 1 && stat.scoringPeriodId === scoringPeriodId);
    if (!projection || !Number.isFinite(projection.appliedTotal)) { problems.push(`${name}: ESPN has no stored projection`); continue; }
    projectedRemaining += projection.appliedTotal;
    remaining.push({ name, projected: Math.round(projection.appliedTotal * 100) / 100, actual: Math.round(Number(entry.playerPoolEntry?.appliedStatTotal ?? 0) * 100) / 100 });
  }
  return { scoredBeforeMnf: Math.round(scored * 100) / 100, projectedRemaining: Math.round(projectedRemaining * 100) / 100, projectedTotal: Math.round((scored + projectedRemaining) * 100) / 100, remaining, problems };
}

async function review(week) {
  const query = new URLSearchParams({ scoringPeriodId: String(week), matchupPeriodId: String(week) });
  for (const view of ['mMatchupScore', 'mBoxscore']) query.append('view', view);
  const payload = await fetchJson(`https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}/segments/0/leagues/${leagueId}?${query}`, true);
  const schedule = weekSchedule(payload, week);
  if (!schedule.length) throw new Error(`ESPN returned no Week ${week} matchups`);
  const nfl = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${season}&seasontype=2&week=${week}&limit=1000`);
  const events = (nfl.events || []).map(event => ({ date: new Date(event.date), teams: (event.competitions?.[0]?.competitors || []).map(c => String(c.team?.id)) }));
  const kickoff = events.map(event => event.date).filter(date => nyParts(date).weekday === 'Monday').sort((a, b) => a - b)[0];
  if (!kickoff) throw new Error(`No Monday Night Football kickoff found for Week ${week}`);
  const kickoffByProTeam = new Map(events.flatMap(event => event.teams.map(id => [id, event.date])));
  const directory = teamDirectory(await readJson(leaguePath));
  const problems = [];
  const matchups = schedule.map(matchup => {
    const sides = ['home', 'away'].map(key => {
      const details = directory.get(Number(matchup[key].teamId));
      if (!details) throw new Error(`ESPN team ${matchup[key].teamId} is not in data/espn-2026.json`);
      const result = projectedAtKickoff(matchup[key], kickoffByProTeam, kickoff, week);
      problems.push(...result.problems.map(problem => `${details.manager}: ${problem}`));
      return { ...details, ...result, finalScore: Number(matchup[key].totalPoints ?? 0) };
    });
    const [home, away] = sides;
    home.winProbability = projectedWinProbability(home.projectedTotal, away.projectedTotal);
    away.winProbability = projectedWinProbability(away.projectedTotal, home.projectedTotal);
    const winner = home.finalScore > away.finalScore ? home : away;
    const loser = winner === home ? away : home;
    delete home.problems; delete away.problems;
    return { home, away, loser: loser.manager, loserWinProbability: loser.winProbability };
  });
  if (problems.length) throw new Error(`Week ${week} review cannot be verified:\n${problems.join('\n')}`);
  const losers = [...matchups].sort((a, b) => b.loserWinProbability - a.loserWinProbability);
  const report = {
    season, week, status: 'retrospective', generatedAt: new Date().toISOString(), firstMnfKickoff: kickoff.toISOString(),
    method: 'Retrospective: points scored by starters whose NFL games kicked off before the first MNF game, plus ESPN\'s stored projection (statSourceId 1) for each starter still to play, run through the standard probability formula. Not a live capture; ESPN\'s stored projection is its last pregame value for each player.',
    brickRecipient: losers[0].loser, brickWinProbability: losers[0].loserWinProbability, matchups
  };
  await writeJson(resolve(root, `data/dick-brick-review-week${week}.json`), report);
  return `Week ${week} retrospective: ${report.brickRecipient} was the biggest losing favorite at ${report.brickWinProbability}%.`;
}

async function main() {
  const mode = process.argv[2] || 'auto';
  if (!['auto', 'capture', 'finalize', 'finalize-wait', 'finalize-pending', 'verify', 'review', 'preliminary', 'preliminary-check', 'wait'].includes(mode)) throw new Error(`Unknown mode: ${mode}`);
  if (mode === 'finalize-pending') return console.log(await finalizePending());
  if (!process.env.ESPN_S2 || !process.env.ESPN_SWID) throw new Error('ESPN_S2 and ESPN_SWID secrets are required; nothing was captured.');
  if (mode === 'verify') return console.log(await verify());
  if (mode === 'wait') return console.log(await waitAndCapture());
  if (mode === 'preliminary') return console.log(await preliminary(new Date(), process.argv[3] === '--scheduled'));
  if (mode === 'preliminary-check') return console.log(await preliminaryCheck(new Date()));
  if (mode === 'review') return console.log(await review(Number(process.argv[3] || 1)));
  if (mode === 'auto' || mode === 'capture') console.log(await capture(new Date()));
  if (mode === 'finalize-wait') return console.log(await finalizeAndWait());
  if (mode === 'auto' || mode === 'finalize') console.log((await finalize()).message);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message || error); process.exitCode = 1; });
}

