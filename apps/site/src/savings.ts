// Savings calculator on /for/enterprises/. One measured number (Moonshine tiny, 6.9 audio seconds per
// second at the 30% cap on the M1 reference laptop, bench/RESULTS.md); everything else is the reader's input.
const AUDIO_S_PER_S = 6.9;

export function start() {
  const form = document.querySelector<HTMLFormElement>('[data-savings]');
  if (!form) return;
  const num = (n: string) => Math.max(0, Number((form.elements.namedItem(n) as HTMLInputElement).value) || 0);
  const out = (k: string, v: string) => { const el = form.querySelector(`[data-out="${k}"]`); if (el) el.textContent = v; };
  const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
  const update = () => {
    const deviceHours = num('devices') * num('hours') * num('days');
    const capacity = deviceHours * AUDIO_S_PER_S; // audio hours per month
    const audio = num('audio');
    const needed = audio / AUDIO_S_PER_S;
    const month = audio * num('price');
    out('capacity', fmt(capacity));
    out('needed', fmt(needed));
    out('share', deviceHours > 0
      ? (needed > deviceHours ? `More than the fleet lends (${fmt(deviceHours)} h)` : `${Math.max(needed / deviceHours * 100, needed > 0 ? 1 : 0).toFixed(0)}% of what the fleet lends`)
      : 'The fleet lends no time');
    out('month', '$' + fmt(month));
    out('year', '$' + fmt(month * 12) + ' a year');
  };
  form.addEventListener('input', update);
  form.addEventListener('submit', e => e.preventDefault());
  update();
}
