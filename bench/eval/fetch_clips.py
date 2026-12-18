"""Downloads the transcription evaluation clips (public, openly licensed) into bench/eval/data.

Usage: python bench/eval/fetch_clips.py [2]   (needs: pip install soundfile numpy)
  "2" adds a second round of clips (between the first round's) to the short sets, to the same manifest.
       python bench/eval/fetch_clips.py fleurs [en,zh,...]
  "fleurs" adds 20 clips per language from Google FLEURS (test split) as sets "fleurs-<code>".

Each clip is saved as 16 kHz mono float32 (.f32) with its human reference transcript and a
"context" text: the references of the neighbouring utterances from the same chapter, call or
meeting, never the clip's own. That stands in for an episode page's public text (show notes,
chapter text), without leaking the sentence being scored.

Sets and licenses (all public, all allow this use):
  en-clean  LibriSpeech test-clean (LibriVox readings)            CC BY 4.0
  en-other  LibriSpeech test-other (harder LibriVox speakers)     CC BY 4.0
  fr        Multilingual LibriSpeech French test (LibriVox)       CC BY 4.0
  en-calls  Earnings-22, company earnings calls (accents, jargon) CC BY-SA 4.0
  en-meet   AMI meeting corpus, headset mics (spontaneous talk)   CC BY 4.0
  fleurs-*  Google FLEURS test split: read Wikipedia sentences    CC BY 4.0
            (Conneau et al. 2022, "FLEURS: Few-shot Learning Evaluation of Universal
            Representations of Speech", huggingface.co/datasets/google/fleurs)
            Each clip is a different sentence. No page context (FLEURS sentences stand alone).
"""
import io, json, os, sys, tarfile, time, urllib.request, urllib.parse
import numpy as np
import soundfile as sf

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')
API = 'https://datasets-server.huggingface.co/rows'
SETS = [
    # name, dataset, config, split, count, text field, group field, min words
    ('en-clean', 'openslr/librispeech_asr', 'clean', 'test', 16, 'text', 'chapter_id', 6),
    ('en-other', 'openslr/librispeech_asr', 'other', 'test', 8, 'text', 'chapter_id', 6),
    ('fr', 'facebook/multilingual_librispeech', 'french', 'test', 24, 'transcript', 'chapter_id', 6),
    ('en-calls', 'distil-whisper/earnings22', 'chunked', 'test', 24, 'transcription', 'file_id', 10),
    ('en-meet', 'edinburghcstr/ami', 'ihm', 'test', 16, 'text', 'meeting_id', 8),
]
WINDOW = 25


def get(url):
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except Exception as e:  # rate limits: wait and retry
            time.sleep(3 + attempt * 5)
            err = e
    raise err


def rows(ds, cfg, split, offset, length):
    q = urllib.parse.urlencode({'dataset': ds, 'config': cfg, 'split': split, 'offset': offset, 'length': length})
    j = json.loads(get(f'{API}?{q}'))
    return j['rows'], j['num_rows_total']


def to16k(x, rate):
    if x.ndim > 1:
        x = x.mean(axis=1)
    if rate != 16000:
        n = int(round(len(x) * 16000 / rate))
        x = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x)
    return x.astype(np.float32)


ROUND2 = {'en-clean': 24, 'en-other': 16, 'en-meet': 16}


def main():
    os.makedirs(OUT, exist_ok=True)
    round2 = sys.argv[1:] == ['2']
    path = os.path.join(OUT, 'manifest.json')
    manifest = json.load(open(path, encoding='utf-8')) if round2 else []
    for name, ds, cfg, split, count, tf, gf, minw in SETS:
        if round2:
            if name not in ROUND2:
                continue
            count = ROUND2[name]
        _, total = rows(ds, cfg, split, 0, 1)
        for i in range(count):
            start = int((i + (0.25 if round2 else 0.5)) * total / count) - WINDOW // 2
            win, _ = rows(ds, cfg, split, max(0, start), WINDOW)
            # the first row from the middle of the window with enough words
            order = sorted(range(len(win)), key=lambda k: abs(k - len(win) // 2))
            pick = next((k for k in order if len(win[k]['row'][tf].split()) >= minw), None)
            if pick is None:
                continue
            row = win[pick]['row']
            ctx = ' '.join(w['row'][tf] for k, w in enumerate(win) if k != pick and w['row'][gf] == row[gf])
            audio, rate = sf.read(io.BytesIO(get(row['audio'][0]['src'])), dtype='float32')
            pcm = to16k(audio, rate)
            cid = f'{name}-{"b" if round2 else ""}{i:02d}'
            pcm.tofile(os.path.join(OUT, cid + '.f32'))
            manifest.append({'id': cid, 'set': name, 'lang': 'fr' if name == 'fr' else 'en',
                             'seconds': round(len(pcm) / 16000, 2), 'reference': row[tf], 'context': ctx,
                             'source': f'{ds}/{cfg}/{split}#{max(0, start) + pick}'})
            print(cid, manifest[-1]['seconds'], 's', row[tf][:60], flush=True)
    with open(os.path.join(OUT, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
    print(len(manifest), 'clips,', round(sum(m['seconds'] for m in manifest) / 60, 1), 'minutes')


# Whisper language code -> FLEURS config. The 10 most spoken languages, then German, Japanese and others.
FLEURS = {
    'en': 'en_us', 'zh': 'cmn_hans_cn', 'hi': 'hi_in', 'es': 'es_419', 'fr': 'fr_fr', 'ar': 'ar_eg',
    'bn': 'bn_in', 'pt': 'pt_br', 'ru': 'ru_ru', 'ur': 'ur_pk', 'id': 'id_id', 'de': 'de_de',
    'ja': 'ja_jp', 'it': 'it_it', 'ko': 'ko_kr', 'tr': 'tr_tr', 'vi': 'vi_vn',
}
FLEURS_URL = 'https://huggingface.co/datasets/google/fleurs/resolve/main/data/'
FLEURS_COUNT = 20


def fleurs(langs):
    """Streams the test tarball and stops once enough clips are read (a few MB, not the whole file)."""
    path = os.path.join(OUT, 'manifest.json')
    manifest = json.load(open(path, encoding='utf-8')) if os.path.exists(path) else []
    for lang in langs:
        cfg = FLEURS[lang]
        name = f'fleurs-{lang}'
        manifest = [m for m in manifest if m['set'] != name]
        # id, file, raw transcription, normalized transcription, characters, samples, gender
        tsv = get(f'{FLEURS_URL}{cfg}/test.tsv').decode('utf-8').splitlines()
        meta = {}
        for line in tsv:
            f = line.split('\t')
            if len(f) >= 3:
                meta[f[1]] = (f[0], f[2])
        seen, n, k = set(), 0, 0
        with urllib.request.urlopen(f'{FLEURS_URL}{cfg}/audio/test.tar.gz', timeout=120) as r:
            with tarfile.open(fileobj=r, mode='r|gz') as tar:
                for member in tar:
                    base = os.path.basename(member.name)
                    if not member.isfile() or base not in meta or meta[base][0] in seen:
                        continue
                    k += 1
                    if k % 2 == 0:  # every other sentence: more speakers, still a short read
                        continue
                    sid, ref = meta[base]
                    seen.add(sid)
                    audio, rate = sf.read(io.BytesIO(tar.extractfile(member).read()), dtype='float32')
                    pcm = to16k(audio, rate)
                    cid = f'{name}-{n:02d}'
                    pcm.tofile(os.path.join(OUT, cid + '.f32'))
                    manifest.append({'id': cid, 'set': name, 'lang': lang, 'seconds': round(len(pcm) / 16000, 2),
                                     'reference': ref, 'context': '', 'source': f'google/fleurs/{cfg}/test#{sid}'})
                    print(cid, manifest[-1]['seconds'], 's', ref[:50], flush=True)
                    n += 1
                    if n >= FLEURS_COUNT:
                        break
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(manifest, f, ensure_ascii=False, indent=1)
    print(len(manifest), 'clips in the manifest')


if __name__ == '__main__':
    if sys.argv[1:2] == ['fleurs']:
        os.makedirs(OUT, exist_ok=True)
        fleurs(sys.argv[2].split(',') if len(sys.argv) > 2 else list(FLEURS))
    else:
        main()
