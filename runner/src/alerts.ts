// Texts for the Marketing Alerts group.
/** One alert per failed post: which post, why each try failed, and what happens next. */
export function failureAlert(f: Record<string, any>, reasons: string[], again: boolean): string {
  const sgt = (ms: unknown) => new Date(Number(ms)).toLocaleString('en-GB', { timeZone: 'Asia/Singapore', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return [
    `❌ ${f.post_id} could not be generated (${f.platform} ${String(f.format).replace(/_/g, ' ')}${f.scheduled_at ? `, planned for ${sgt(f.scheduled_at)}` : ''})`,
    f.topic ? `Topic: ${f.topic}` : '',
    'Why:',
    ...reasons.map((r) => `• ${r.length > 330 ? `${r.slice(0, 327)}…` : r}`),
    again ? 'Next: the next daily run (17:00) tries it again, if it can still be approved in time.' : 'Next: no automatic tries left. Set its status to "planned" in Lark Base to try again.',
  ].filter(Boolean).join('\n');
}
