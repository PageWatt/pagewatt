# Causes

Open-data jobs that sites can donate their readers' idle capacity to (SPEC §3.3). Every cause
processes public data only and publishes its results openly.

## Open books index (`cause-open-books`)

A semantic search index of public-domain books (Project Gutenberg texts), built by readers'
browsers. The embeddings are published under **CC0** at
`https://api.pagewatt.com/v1/sites/cause-open-books/jobs/<id>/results`, with the passages at
`…/catalog`.

```sh
node scripts/open-books.ts local     # or prod: creates the job with the admin token
node scripts/open-books.ts prod 2   # batch 2: twelve more classics (a second job)
node scripts/open-books.ts prod 3   # batch 3: eleven more (keeps work open once batch 2 is done)
```

## Where the results go: the Internet Archive

Every night (cron `20 0 * * *`, `apps/platform/src/publish.ts`) each cause job with newly finished work is
uploaded as one gzipped JSON Lines file to the cause's Internet Archive item, e.g.
`https://archive.org/details/pagewatt-open-books-index`. One line per passage:
`{ ref, title, source, text, vector, checkedTwice }`, CC0. The archive accepts uploads from anyone and keeps
them whether or not PageWatt keeps running; no one has to approve them. The admin console (Controls) has
"Publish now".

Secrets (from archive.org/account/s3.php, on an archive.org account that belongs to PageWatt):

```sh
npx wrangler secret put IA_ACCESS_KEY
npx wrangler secret put IA_SECRET_KEY
```

A cause qualifies when its input is public, its output is useful to someone without PageWatt, and it can be
delivered to a place that takes it without anyone's approval. Edits to Wikipedia, Wikimedia Commons or
Wikidata need bot approval from their communities, so they are not automatic receivers.
