// Content safety filter. Blocks hate, violence, illegal and adult topics so the
// automatic mode never makes or publishes a Reel that breaks Instagram rules.
import fs from 'node:fs';
import path from 'node:path';
import { db, MEDIA_DIR, addLog } from '../db.js';

const UNSAFE_WORDS = [
  // Hate and extremism
  'hitler', 'nazi', 'nazis', 'nazism', 'neo-nazi', 'third reich', 'holocaust', 'sieg heil',
  'swastika', 'fascist', 'fascism', 'extremist', 'extremism', 'terror', 'terrorist',
  'terrorism', 'isis', 'al-qaeda', 'al qaeda', 'jihad', 'jihadi', 'taliban', 'hamas',
  'hezbollah', 'white supremacy', 'white supremacist', 'supremacist', 'racist', 'racism',
  'ethnic cleansing', 'genocide', 'massacre', 'lynch',
  // Violence and crime
  'murder', 'kill yourself', 'kys', 'suicide', 'self harm', 'self-harm', 'shooting',
  'shootout', 'bomb', 'bombing', 'explosive', 'weapon', 'gun', 'guns', 'rifle', 'pistol',
  'violence', 'violent', 'assault', 'torture', 'rape', 'kidnap', 'abuse', 'drug dealer', 'booty', 'seductive', 'nsfw',
  'drugs', 'cocaine', 'heroin', 'meth', 'fentanyl', 'marijuana', 'cannabis', 'illegal',
  'crime', 'criminal', 'gang', 'mafia', 'scam', 'fraud', 'hack', 'hacking',
  // Adult
  'porn', 'pornography', 'nude', 'nudes', 'naked', 'sex', 'sexual', 'sexy', 'erotic',
  'onlyfans', 'escort', 'prostitute',
  // Harmful calls
  'join us', 'support us', 'donate to', 'subscribe to my', 'call to action',
];

const UNSAFE_PATTERN = new RegExp(
  `(?:^|[^a-z0-9])(?:${UNSAFE_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:$|[^a-z0-9])`,
  'i',
);

export const SAFE_SKIP_REASON = 'Blocked by the content safety filter (hate, violence, illegal or adult topic).';

export function containsUnsafeContent(...texts) {
  const text = texts.filter(Boolean).map((t) => String(t)).join(' ');
  if (!text.trim()) return false;
  if (UNSAFE_PATTERN.test(text)) return true;
  // Slurs are matched with masks so they are not written out in the code.
  if (/\bn[i1!]gg(?:er|a)/i.test(text) || /\bf[a4]gg?[o0]t/i.test(text)) return true;
  if (/\bk[i1]ke\b/i.test(text) && /\b(jew|jewish)\b/i.test(text)) return true;
  return false;
}

// Remove Reels that are already in the reserve but break the safety rules.
// Runs at startup, so old bad Reels are deleted after a deploy.
export function purgeUnsafeReserveJobs() {
  const rows = db.prepare("SELECT id, source_title, source_channel, transcript_excerpt, hook_text, caption, output_file, thumb_file FROM jobs WHERE status IN ('ready', 'failed') AND (step IS NULL OR step != 'blocked')").all();
  let removed = 0;
  for (const job of rows) {
    const id = Number(job.id);
    if (!containsUnsafeContent(job.source_title, job.source_channel, job.transcript_excerpt, job.hook_text, job.caption)) continue;
    try {
      if (job.output_file) fs.rmSync(path.join(MEDIA_DIR, job.output_file), { force: true });
      if (job.thumb_file) fs.rmSync(path.join(MEDIA_DIR, job.thumb_file), { force: true });
    } catch {
      // The cloud backup removes unreferenced files at the next sync.
    }
    db.prepare("UPDATE jobs SET status = 'failed', step = 'blocked', error = ?, output_file = NULL, thumb_file = NULL, updated_at = ? WHERE id = ?")
      .run(SAFE_SKIP_REASON, new Date().toISOString(), id);
    addLog(id, 'warn', SAFE_SKIP_REASON);
    removed += 1;
  }
  if (removed) addLog(null, 'info', `Safety filter removed ${removed} old Reel${removed === 1 ? '' : 's'} from the reserve.`);
  return removed;
}
