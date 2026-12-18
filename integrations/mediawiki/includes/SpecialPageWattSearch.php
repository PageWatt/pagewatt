<?php
/**
 * Special:PageWattSearch: search the wiki by meaning, with an index built by its own readers'
 * browsers (the <pagewatt-search> widget). The query is embedded in the reader's browser; nothing
 * typed here is sent to PageWatt.
 *
 * @file
 */

namespace MediaWiki\Extension\PageWatt;

use MediaWiki\Html\Html;
use MediaWiki\SpecialPage\SpecialPage;

class SpecialPageWattSearch extends SpecialPage {

	public function __construct() {
		parent::__construct( 'PageWattSearch' );
	}

	/**
	 * @param string|null $par
	 * @return void
	 */
	public function execute( $par ) {
		$this->setHeaders();
		$out = $this->getOutput();
		$config = $this->getConfig();
		$site = $config->get( 'PageWattSiteId' );
		if ( $site === '' || !Hooks::isPublic() ) {
			$out->addWikiMsg( 'pagewatt-search-off' );
			return;
		}
		$out->addWikiMsg( 'pagewatt-search-intro' );
		$out->addHeadItem( 'pagewatt-search', Html::element( 'script', [
			'src' => rtrim( $config->get( 'PageWattCdn' ), '/' ) . '/search.js',
			'defer' => true,
		] ) );
		$out->addHTML( Html::element( 'pagewatt-search', [
			'site' => $site,
			'job' => $config->get( 'PageWattSearchJob' ) ?: 'latest',
			'api' => rtrim( $config->get( 'PageWattApi' ), '/' ),
			'placeholder' => $this->msg( 'pagewatt-search-placeholder' )->text(),
		] ) );
	}

	/** @return string */
	protected function getGroupName() {
		return 'pages';
	}
}
