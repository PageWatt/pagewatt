<?php
/**
 * Adds the PageWatt runner to a public wiki's article pages, and the footer link.
 *
 * The runner asks each reader before anything runs (consent banner), shows a meter with Pause and
 * Stop, and works only while the tab is in view. Only public wikis get it: PageWatt jobs may only
 * process content that anyone can already read.
 *
 * @file
 */

namespace MediaWiki\Extension\PageWatt;

use MediaWiki\Html\Html;
use MediaWiki\MediaWikiServices;
use MediaWiki\Output\OutputPage;
use MediaWiki\Permissions\PermissionManager;
use MediaWiki\Title\Title;
use Skin;

// The handlers below match the BeforePageDisplay and SkinAddFooterLinks hooks. They don't name the
// hook interfaces, which moved between MediaWiki versions; MediaWiki calls the methods either way.
class Hooks {

	/**
	 * Can anyone read this wiki (and this page, when given) without logging in?
	 * Private wikis, and pages hidden from anonymous readers, never get PageWatt.
	 *
	 * @param Title|null $title
	 * @return bool
	 */
	public static function isPublic( ?Title $title = null ): bool {
		$services = MediaWikiServices::getInstance();
		if ( !$services->getGroupPermissionsLookup()->groupHasPermission( '*', 'read' ) ) {
			return false;
		}
		if ( $title === null ) {
			return true;
		}
		$anon = $services->getUserFactory()->newAnonymous();
		return $services->getPermissionManager()->userCan( 'read', $anon, $title, PermissionManager::RIGOR_QUICK );
	}

	/**
	 * Article views (content namespaces) and the search page get the runner; edit forms, history,
	 * diffs and other special pages don't.
	 *
	 * @param OutputPage $out
	 * @return bool
	 */
	private static function wantsRunner( OutputPage $out ): bool {
		$config = $out->getConfig();
		if ( $config->get( 'PageWattSiteId' ) === '' ) {
			return false;
		}
		$title = $out->getTitle();
		if ( $title === null ) {
			return false;
		}
		if ( $title->isSpecial( 'PageWattSearch' ) ) {
			return self::isPublic();
		}
		if ( $out->getContext()->getActionName() !== 'view' || !$title->isContentPage() || !$title->exists() ) {
			return false;
		}
		if ( $out->getRequest()->getVal( 'oldid' ) !== null || $out->getRequest()->getVal( 'diff' ) !== null ) {
			return false;
		}
		return self::isPublic( $title );
	}

	/**
	 * @param OutputPage $out
	 * @param Skin $skin
	 * @return void
	 */
	public function onBeforePageDisplay( $out, $skin ): void {
		if ( !self::wantsRunner( $out ) ) {
			return;
		}
		$config = $out->getConfig();
		$cap = max( 5, min( 100, (int)$config->get( 'PageWattCap' ) ) );
		$out->addHeadItem( 'pagewatt-runner', Html::element( 'script', [
			'src' => rtrim( $config->get( 'PageWattCdn' ), '/' ) . '/runner.js',
			'data-site' => $config->get( 'PageWattSiteId' ),
			'data-name' => $config->get( 'Sitename' ),
			'data-cap' => (string)$cap,
			// Devices (pagewatt.com/docs/devices/): computers on battery, phones and tablets, mobile data.
			'data-cap-battery' => (string)max( 5, min( 100, (int)$config->get( 'PageWattCapBattery' ) ) ),
			'data-battery' => $config->get( 'PageWattBattery' ) ? 'on' : 'off',
			'data-mobile' => in_array( $config->get( 'PageWattMobile' ), [ 'on', 'charging', 'off' ], true ) ? $config->get( 'PageWattMobile' ) : 'on',
			'data-cap-mobile' => (string)max( 5, min( 30, (int)$config->get( 'PageWattCapMobile' ) ) ),
			'data-mobile-data' => $config->get( 'PageWattMobileData' ) ? 'on' : 'off',
			'data-api' => rtrim( $config->get( 'PageWattApi' ), '/' ),
			'defer' => true,
		] ) );
		if ( $config->get( 'PageWattFooterLink' ) ) {
			$out->addModules( 'ext.pageWatt.lend' );
		}
	}

	/**
	 * "Lend compute" in the footer, next to Privacy policy and About, on pages that have the runner.
	 *
	 * @param Skin $skin
	 * @param string $key
	 * @param array &$footerItems
	 * @return void
	 */
	public function onSkinAddFooterLinks( Skin $skin, string $key, array &$footerItems ) {
		if ( $key !== 'places' || !$skin->getConfig()->get( 'PageWattFooterLink' ) || !self::wantsRunner( $skin->getOutput() ) ) {
			return;
		}
		$footerItems['pagewatt'] = Html::element( 'a', [
			'href' => '#',
			'class' => 'pagewatt-lend',
			'title' => $skin->msg( 'pagewatt-lend-title' )->text(),
		], $skin->msg( 'pagewatt-lend' )->text() );
	}
}
