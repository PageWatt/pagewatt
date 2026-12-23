// math.pagewatt.com: one page that explains trial factoring of Mersenne numbers for GIMPS and lets a visitor run
// PageWatt's trial-factoring program on their own graphics processor, on demand. The page loads the same runtime file
// the runner uses (checked against the sha256 pinned in @pagewatt/spec) and sends nothing anywhere.
import { TRIAL_FACTOR } from '../../../packages/spec/src/math.ts';
import type { SiteBuilder } from './build.ts';

const CODE = 'https://github.com/PageWatt/pagewatt/tree/main/packages/factor';

export function buildMath(site: SiteBuilder) {
  const file = TRIAL_FACTOR.files.module, sha = TRIAL_FACTOR.files.sha256[file]!;
  const s = site('math', 'Trial factoring in the browser', 'The Great Internet Mersenne Prime Search (GIMPS) is a project of Mersenne Research, Inc. This page is not affiliated with GIMPS or Mersenne Research, Inc.', 'math.js', '', {
    runner: false,
    footer: `<p>This is a demonstration page of <a href="https://pagewatt.com/">PageWatt</a>. The program runs only when the button is pressed, only on this device, and its results are shown on this page and sent nowhere. <a href="${CODE}">Source code</a> (Apache-2.0).</p>`
  });
  s.page('/', 'Trial factoring in the browser', 'Trial factoring of Mersenne numbers on a web browser’s graphics processor, with a program written for PageWatt and a test that runs on the visitor’s own device.', `<h1>Trial factoring in the browser</h1>
<p>A Mersenne number is a number of the form M(<i>p</i>) = 2<sup><i>p</i></sup> − 1. The <a href="https://www.mersenne.org/">Great Internet Mersenne Prime Search</a> (GIMPS), a volunteer project founded in 1996, searches for the values of <i>p</i> that make M(<i>p</i>) prime. Before a number is tested for primality, which takes days of computation, it is searched for small factors. A factor found this way proves that the number is not prime and removes the need for the longer test.</p>
<p>Any factor <i>q</i> of M(<i>p</i>) has the form 2<i>kp</i> + 1 and leaves a remainder of 1 or 7 when divided by 8. Trial factoring tests every such candidate between two powers of two by computing 2<sup><i>p</i></sup> modulo <i>q</i>: the candidate divides M(<i>p</i>) exactly when the result is 1. The work divides into independent pieces, which suits the graphics processors of many separate computers.</p>
<h2>The program</h2>
<p>PageWatt's trial-factoring program is written in WGSL, the shading language of WebGPU, and runs in a web browser without an installation. It splits the candidates into 4,620 classes, of which the 960 that can contain a factor are tested, skips the candidates divisible by a prime from 13 to 65,521 (about three in four) with a sieve in the graphics processor's workgroup memory, and computes with 96-bit numbers, which covers candidates below 2<sup>95</sup>. Its results have been compared with an exact reference computation, and every result carries a checksum of all the candidates tested, so that two computers given the same piece can be checked against each other. On an Intel Iris Xe laptop graphics processor it processes about 160 million candidates per second, counted before the sieve (version 1.1, December 2026). This is about a fifth of the speed of mfakto, the established OpenCL program for GIMPS, on the same kind of processor. Its result lines follow the JSON format of the existing GIMPS programs, including their checksum.</p>
<p>Websites that use PageWatt are intended to be able to donate their readers' spare capacity to GIMPS. This is not yet switched on: it waits for GIMPS to accept results from this program, and until then no result is reported to the project.</p>
<h2>Test on this device</h2>
<p>The test below runs the program on this device's graphics processor at full speed for a few seconds. It looks for published factors of seven Mersenne numbers, each hidden among thousands of other candidates, and then measures the speed on one piece of 134 million candidates at the size of current GIMPS work. It pauses while this tab is hidden.</p>
<div class="tf" data-runtime="${TRIAL_FACTOR.url}" data-sha256="${sha}">
<p><button type="button" data-run>Run the test</button> <span class="muted" data-status></span></p>
<table class="tf-table" hidden><thead><tr><th>Number</th><th>Published factor</th><th>Result</th></tr></thead><tbody data-rows></tbody></table>
<p data-speed></p>
</div>`);
  s.finish();
}
