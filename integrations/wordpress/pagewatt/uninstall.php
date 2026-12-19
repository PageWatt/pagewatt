<?php
/**
 * Removes the plugin's only stored data, its settings, when it is deleted.
 *
 * @package PageWatt
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}
delete_option( 'pagewatt' );
