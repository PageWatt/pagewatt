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
