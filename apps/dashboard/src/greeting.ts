// The overview's greeting ("Good morning, the operator"): by the time of day on this device, sometimes
// "Welcome back" or "Hello" instead. Picked once per page load, so it doesn't change while the page refreshes.

const roll = Math.random();

export function greeting(name: string | null | undefined, now = new Date(), r = roll): string {
  const h = now.getHours();
  const time = h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : h < 23 ? 'Good evening' : 'Working late';
  const options = [time, time, time, 'Welcome back', 'Hello'];
  const pick = options[Math.min(options.length - 1, Math.floor(r * options.length))]!;
  return name ? `${pick}, ${name}` : pick;
}
