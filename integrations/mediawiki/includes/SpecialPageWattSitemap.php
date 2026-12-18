<?php
/**
 * Special:PageWattSitemap: an XML sitemap of the wiki's public articles, for PageWatt's
 * "search index from sitemap" job (dashboard.pagewatt.com). Lists the 1,000 most recently
 * changed articles in the content namespaces that an anonymous reader can open; redirects are left out.
 *
 * @file
 */

namespace MediaWiki\Extension\PageWatt;

use MediaWiki\MediaWikiServices;
use MediaWiki\Permissions\PermissionManager;
use MediaWiki\SpecialPage\UnlistedSpecialPage;
use MediaWiki\Title\Title;

class SpecialPageWattSitemap extends UnlistedSpecialPage {

	/** PageWatt reads at most 1,000 pages per sitemap job. */
	private const LIMIT = 1000;

	public function __construct() {
		parent::__construct( 'PageWattSitemap' );
	}

	/**
	 * @param string|null $par
	 * @return void
	 */
	public function execute( $par ) {
		$this->getOutput()->disable();
		$response = $this->getRequest()->response();
		if ( !Hooks::isPublic() ) {
			$response->statusHeader( 404 );
			$response->header( 'Content-Type: text/plain; charset=utf-8' );
			echo "This wiki is not public, so it has no PageWatt sitemap.\n";
			return;
		}

		$services = MediaWikiServices::getInstance();
		$rows = $services->getConnectionProvider()->getReplicaDatabase()->newSelectQueryBuilder()
			->select( [ 'page_namespace', 'page_title', 'page_touched' ] )
			->from( 'page' )
			->where( [
				'page_namespace' => $this->getConfig()->get( 'ContentNamespaces' ),
				'page_is_redirect' => 0,
			] )
			->orderBy( 'page_touched', 'DESC' )
			->limit( self::LIMIT )
			->caller( __METHOD__ )
			->fetchResultSet();

		$anon = $services->getUserFactory()->newAnonymous();
		$permissions = $services->getPermissionManager();
		$xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n";
		foreach ( $rows as $row ) {
			$title = Title::makeTitle( (int)$row->page_namespace, $row->page_title );
			if ( !$permissions->userCan( 'read', $anon, $title, PermissionManager::RIGOR_QUICK ) ) {
				continue;
			}
			$xml .= '<url><loc>' . htmlspecialchars( $title->getCanonicalURL() ) . '</loc><lastmod>' .
				wfTimestamp( TS_ISO_8601, $row->page_touched ) . "</lastmod></url>\n";
		}
		$xml .= "</urlset>\n";

		$response->header( 'Content-Type: application/xml; charset=utf-8' );
		$response->header( 'Cache-Control: public, max-age=3600' );
		echo $xml;
	}
}
