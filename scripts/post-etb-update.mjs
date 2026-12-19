import fs from 'node:fs';

const ENV = 'C:/Users/joesp/Documents/GitHub/discord-archivist/.env';
const CHANNEL = '1464830143569858733'; // DM: SanGawku, ggurov
const BASE = 'C:/Users/joesp/Desktop/etb_logs';

const env = fs.readFileSync(ENV, 'utf8');
const line = env.split(/\r?\n/).find((l) => l.startsWith('DISCORD_USER_TOKEN='));
if (!line) { console.error('no user token'); process.exit(1); }
const token = line.slice('DISCORD_USER_TOKEN='.length).trim().replace(/^["']|["']$/g, '');
if (!token) { console.error('empty token'); process.exit(1); }

const content = `ETB bench update (epicECUv1) — logs attached.

Two fixes since the last round:

1) Bias/feed-forward table had its knee at ~5% TPS; this body is spring-neutral at ~9%, so it injected ~30% duty error at small openings. Now measured deterministically through the firmware's own integrator (zero the bias, deadband off, dither on, let the PID settle at each target). Closed-end tracking went from +0.73% to +0.04% error at a 9% target.

2) PID cycle-time bug: the timer was reset only on ticks that actually ran the PID. After coasting in the position deadband, the first PID tick integrated over the whole coasting interval — an integral kick proportional to dwell, worst at the top of travel. That is the exaggerated closing overshoot near WOT. Cycle time is now sampled every tick and clamped.

120 s logs, 62.5 Hz, same random and small-step (±2%) scenarios:
  steady error             0.55% -> 0.17%
  top-of-travel overshoot  max 15.2% -> 0.5%
  step ladder              11/11, 0 limit-cycle crossings

Attached: run1 (0.55% deadband), run2 (0.15%), run3 (cycle-time fix). .mlg opens in MLV; CSV dumps are beside them locally.

Caveat: the ECU dropped off USB during the final reflash, so run3 is the previous image with the cycle-time fix, not yet re-flashed with the dt clamp.`;

const files = [
  `${BASE}/run1_deadband055/etb_random_120s_deadband055.mlg`,
  `${BASE}/run1_deadband055/etb_close_120s_deadband055.mlg`,
  `${BASE}/run2_deadband015/etb_random_120s_deadband015.mlg`,
  `${BASE}/run2_deadband015/etb_close_120s_deadband015.mlg`,
  `${BASE}/run3_timebase_fix/etb_close_120s_timebase_fix.mlg`,
];

const form = new FormData();
form.append('content', content);
files.forEach((p, i) => {
  const buf = fs.readFileSync(p);
  form.append(`files[${i}]`, new Blob([buf]), p.split('/').pop());
});

const res = await fetch(`https://discord.com/api/v10/channels/${CHANNEL}/messages`, {
  method: 'POST',
  headers: { authorization: token },
  body: form,
});
const body = await res.text();
console.log('status', res.status);
try {
  const j = JSON.parse(body);
  console.log('message_id', j.id, 'attachments', (j.attachments || []).map((a) => a.filename));
  if (!res.ok) console.log('error', JSON.stringify(j).slice(0, 400));
} catch {
  console.log(body.slice(0, 400));
}
