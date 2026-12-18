// Plaintext side helpers: a tiny logistic regression trained by the customer, and the public
// test dataset (UCI Breast Cancer Wisconsin Diagnostic, CC BY 4.0, 569 rows x 30 features).

import type { LinearModel } from './ckks.ts';

export interface Dataset { x: number[][]; y: number[] }

/** Parses wdbc.data (id, M/B, 30 numbers). M = 1. */
export function parseWdbc(text: string): Dataset {
  const x: number[][] = [];
  const y: number[] = [];
  for (const line of text.split('\n')) {
    const f = line.trim().split(',');
    if (f.length < 32) continue;
    y.push(f[1] === 'M' ? 1 : 0);
    x.push(f.slice(2).map(Number));
  }
  return { x, y };
}

/** Standardizes with the training set's mean/std (customer side, before encryption). */
export function standardize(train: number[][], rows: number[][]): number[][] {
  const d = train[0]!.length;
  const mean = Array.from({ length: d }, (_, j) => train.reduce((s, r) => s + r[j]!, 0) / train.length);
  const std = Array.from({ length: d }, (_, j) =>
    Math.sqrt(train.reduce((s, r) => s + (r[j]! - mean[j]!) ** 2, 0) / train.length) || 1);
  return rows.map((r) => r.map((v, j) => (v - mean[j]!) / std[j]!));
}

/** Plain batch gradient descent with L2. Deterministic. */
export function trainLogistic(x: number[][], y: number[], epochs = 500, lr = 0.1, l2 = 0.01): LinearModel {
  const d = x[0]!.length;
  const w = new Array<number>(d).fill(0);
  let b = 0;
  for (let e = 0; e < epochs; e++) {
    const gw = new Array<number>(d).fill(0);
    let gb = 0;
    x.forEach((r, i) => {
      const p = 1 / (1 + Math.exp(-(dot(w, r) + b)));
      const err = p - y[i]!;
      for (let j = 0; j < d; j++) gw[j]! += err * r[j]!;
      gb += err;
    });
    for (let j = 0; j < d; j++) w[j] = w[j]! - lr * (gw[j]! / x.length + l2 * w[j]!);
    b -= lr * gb / x.length;
  }
  return { weights: w, bias: b };
}

export const dot = (a: number[], b: number[]): number => a.reduce((s, v, i) => s + v * b[i]!, 0);
export const plainScore = (m: LinearModel, r: number[]): number => dot(m.weights, r) + m.bias;
