// The private request form (/contact/): sends to POST /v1/contact. Uses nothing but the fields shown.
const form = document.querySelector<HTMLFormElement>('#contact-form')!;
const out = document.querySelector<HTMLElement>('#contact-msg')!;
const api = ['localhost', '127.0.0.1'].includes(location.hostname) ? 'http://localhost:8799/api' : 'https://api.pagewatt.com/v1';

form.hidden = false;
form.onsubmit = async e => {
  e.preventDefault();
  const button = form.querySelector('button')!;
  button.disabled = true;
  out.textContent = 'Sending…';
  try {
    const r = await fetch(`${api}/contact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    const d = await r.json() as { error?: string; reference?: string };
    if (!r.ok) throw new Error(d.error ?? 'The message could not be sent.');
    form.reset();
    out.textContent = `The message was received${d.reference ? ` under the reference ${d.reference}` : ''}. The answer will be sent to the address given.`;
  } catch (err) { out.textContent = err instanceof TypeError ? 'The message could not be sent. Please try again later.' : (err as Error).message; }
  button.disabled = false;
};
export {};
