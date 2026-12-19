# PageWatt for WordPress

This plugin adds PageWatt to a public WordPress site. Readers who agree lend a limited part of their browser's GPU,
which is used to build a **search by meaning** for the site. The [documentation](https://pagewatt.com/docs/wordpress/)
describes its installation and settings.

- `pagewatt/`: the plugin (`pagewatt.php`, `uninstall.php` and the `readme.txt` of the WordPress plugin directory).
- `pack.ts`: writes the zip offered on pagewatt.com (`node integrations/wordpress/pack.ts`).
- `test/e2e.mjs`: runs the plugin in WordPress Playground, a WordPress that needs no installation, and checks what it
  adds to each kind of page (`node integrations/wordpress/test/e2e.mjs`).

The runner is added only to published pages without a password, and never to previews, private pages, search results,
feeds or the administration. Sites with members-only content can exclude more pages:

```php
add_filter( 'pagewatt_is_public', fn( $public ) => $public && ! my_page_is_members_only() );
```

The filters `pagewatt_api` and `pagewatt_cdn` change the addresses of the service for a self-hosted installation.
