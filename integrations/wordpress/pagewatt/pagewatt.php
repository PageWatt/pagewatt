<?php
/**
 * Plugin Name:       PageWatt
 * Plugin URI:        https://pagewatt.com/docs/wordpress/
 * Description:       Readers who agree lend a limited part of their browser's GPU, which builds a search by meaning for the site. Nothing runs without the reader's consent.
 * Version:           0.1.0
 * Requires at least: 6.3
 * Requires PHP:      7.4
 * Author:            PageWatt
 * Author URI:        https://pagewatt.com/
 * License:           Apache-2.0
 * License URI:       https://www.apache.org/licenses/LICENSE-2.0
 * Text Domain:       pagewatt
 *
 * The runner asks each reader before anything runs (consent banner), shows a meter with Pause and Stop, and works only
 * while the tab is in view. It is added only to content that anyone can read without logging in, because PageWatt jobs
 * may only process public content.
 *
 * @package PageWatt
 */

namespace PageWatt;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const OPTION   = 'pagewatt';
const DEFAULTS = array(
	'site'     => '',
	'verify'   => '',
	'cap'      => 30,
	'position' => 'bottom-right',
	'job'      => 'latest',
	'link'     => 1,
);
const POSITIONS = array( 'bottom-right', 'bottom-left', 'bottom', 'top', 'center' );

/** The settings, completed with the defaults. */
function settings(): array {
	$saved = get_option( OPTION, array() );
	return array_merge( DEFAULTS, is_array( $saved ) ? array_intersect_key( $saved, DEFAULTS ) : array() );
}

/** Addresses of the service. A self-hosted installation changes them with the filters pagewatt_cdn and pagewatt_api. */
function cdn(): string {
	return untrailingslashit( (string) apply_filters( 'pagewatt_cdn', 'https://cdn.pagewatt.com' ) );
}
function api(): string {
	return untrailingslashit( (string) apply_filters( 'pagewatt_api', 'https://api.pagewatt.com' ) );
}

/**
 * Whether the current page can be read by anyone: a published page without a password, or a public list of pages.
 * Previews, drafts, private and password-protected content, searches, feeds and errors never get the runner.
 */
function is_public_view(): bool {
	if ( is_admin() || is_preview() || is_customize_preview() || is_404() || is_search() || is_feed() || is_embed() ) {
		return false;
	}
	if ( is_singular() ) {
		$post   = get_queried_object();
		$public = $post instanceof \WP_Post && 'publish' === get_post_status( $post ) && '' === $post->post_password && is_post_type_viewable( $post->post_type );
	} else {
		$public = is_home() || is_front_page() || is_archive();
	}
	/** Sites with members-only content return false here for pages that visitors cannot read in full. */
	return (bool) apply_filters( 'pagewatt_is_public', $public );
}

function enqueue_runner(): void {
	if ( '' === settings()['site'] || ! is_public_view() ) {
		return;
	}
	// No version in the address: the CDN always serves the current runner.
	wp_enqueue_script( 'pagewatt-runner', cdn() . '/runner.js', array(), null, array( 'strategy' => 'defer' ) ); // phpcs:ignore WordPress.WP.EnqueuedResourceParameters.MissingVersion
	wp_add_inline_script(
		'pagewatt-runner',
		'document.addEventListener("click",function(e){var a=e.target.closest&&e.target.closest(".pagewatt-lend");if(a){e.preventDefault();if(window.PageWatt)window.PageWatt.start();}});',
		'before'
	);
}
add_action( 'wp_enqueue_scripts', __NAMESPACE__ . '\enqueue_runner' );

/** Adds the runner's settings to its script tag. */
function runner_attributes( string $tag, string $handle ): string {
	if ( 'pagewatt-runner' !== $handle ) {
		return $tag;
	}
	$s          = settings();
	$attributes = array(
		'data-site'     => $s['site'],
		'data-name'     => wp_specialchars_decode( get_bloginfo( 'name' ), ENT_QUOTES ),
		'data-cap'      => (string) $s['cap'],
		'data-position' => $s['position'],
		'data-api'      => api(),
	);
	$html = '';
	foreach ( $attributes as $name => $value ) {
		$html .= sprintf( ' %s="%s"', $name, esc_attr( $value ) );
	}
	return str_replace( ' src=', $html . ' src=', $tag );
}
add_filter( 'script_loader_tag', __NAMESPACE__ . '\runner_attributes', 10, 2 );

/** "Lend compute" link: lets readers who refused change their mind. */
function lend_link(): string {
	if ( '' === settings()['site'] || ! is_public_view() ) {
		return '';
	}
	return '<a href="#" class="pagewatt-lend">' . esc_html__( 'Lend compute', 'pagewatt' ) . '</a>';
}
add_shortcode( 'pagewatt_lend', __NAMESPACE__ . '\lend_link' );

function footer_link(): void {
	$link = settings()['link'] ? lend_link() : '';
	if ( '' !== $link ) {
		echo '<p class="pagewatt-footer" style="text-align:center;font-size:.875em">' . wp_kses_post( $link ) . '</p>';
	}
}
add_action( 'wp_footer', __NAMESPACE__ . '\footer_link', 5 );

/** [pagewatt_search]: search by meaning. The query is processed in the reader's browser and is not sent to PageWatt. */
function search_box( $attributes ): string {
	$s = settings();
	if ( '' === $s['site'] ) {
		return '';
	}
	$a = shortcode_atts(
		array(
			'job'         => $s['job'],
			'placeholder' => __( 'Search by meaning', 'pagewatt' ),
		),
		$attributes,
		'pagewatt_search'
	);
	wp_enqueue_script( 'pagewatt-search', cdn() . '/search.js', array(), null, array( 'strategy' => 'defer' ) ); // phpcs:ignore WordPress.WP.EnqueuedResourceParameters.MissingVersion
	return sprintf(
		'<pagewatt-search site="%s" job="%s" api="%s" placeholder="%s"></pagewatt-search>',
		esc_attr( $s['site'] ),
		esc_attr( $a['job'] ),
		esc_attr( api() ),
		esc_attr( $a['placeholder'] )
	);
}
add_shortcode( 'pagewatt_search', __NAMESPACE__ . '\search_box' );

/** Serves /.well-known/pagewatt-verify.txt, which proves to PageWatt that the domain belongs to the owner of the account. */
function verification_file(): void {
	$code = settings()['verify'];
	$path = wp_parse_url( isset( $_SERVER['REQUEST_URI'] ) ? esc_url_raw( wp_unslash( $_SERVER['REQUEST_URI'] ) ) : '', PHP_URL_PATH );
	if ( '' === $code || '/.well-known/pagewatt-verify.txt' !== $path ) {
		return;
	}
	nocache_headers();
	header( 'Content-Type: text/plain; charset=utf-8' );
	echo esc_html( $code ) . "\n";
	exit;
}
add_action( 'init', __NAMESPACE__ . '\verification_file' );

// ---- Settings page ----

/** Keeps only valid values; an invalid one falls back to its default. */
function sanitize( $input ): array {
	$input = is_array( $input ) ? $input : array();
	$text  = static function ( string $key ) use ( $input ): string {
		return isset( $input[ $key ] ) && is_scalar( $input[ $key ] ) ? trim( sanitize_text_field( (string) $input[ $key ] ) ) : '';
	};
	$site = strtolower( $text( 'site' ) );
	if ( '' !== $site && ! preg_match( '/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/', $site ) ) {
		if ( function_exists( 'add_settings_error' ) ) { // only defined in the administration
			add_settings_error( OPTION, 'site', __( 'The site id contains only letters, digits and hyphens. It is shown in the PageWatt dashboard.', 'pagewatt' ) );
		}
		$site = '';
	}
	$verify = $text( 'verify' );
	$job    = $text( 'job' );
	return array(
		'site'     => $site,
		'verify'   => preg_match( '/^pagewatt-verify=[A-Za-z0-9_-]{8,128}$/', $verify ) ? $verify : '',
		'cap'      => max( 5, min( 100, (int) ( $text( 'cap' ) !== '' ? $text( 'cap' ) : DEFAULTS['cap'] ) ) ),
		'position' => in_array( $text( 'position' ), POSITIONS, true ) ? $text( 'position' ) : DEFAULTS['position'],
		'job'      => preg_match( '/^[A-Za-z0-9-]{1,64}$/', $job ) ? $job : DEFAULTS['job'],
		'link'     => empty( $input['link'] ) ? 0 : 1,
	);
}

add_action(
	'admin_init',
	static function (): void {
		register_setting(
			OPTION,
			OPTION,
			array(
				'type'              => 'array',
				'sanitize_callback' => __NAMESPACE__ . '\sanitize',
				'default'           => DEFAULTS,
			)
		);
	}
);
add_action(
	'admin_menu',
	static function (): void {
		add_options_page( 'PageWatt', 'PageWatt', 'manage_options', 'pagewatt', __NAMESPACE__ . '\settings_page' );
	}
);
add_filter(
	'plugin_action_links_' . plugin_basename( __FILE__ ),
	static function ( array $links ): array {
		array_unshift( $links, '<a href="' . esc_url( admin_url( 'options-general.php?page=pagewatt' ) ) . '">' . esc_html__( 'Settings', 'pagewatt' ) . '</a>' );
		return $links;
	}
);

function settings_page(): void {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}
	$s       = settings();
	$sitemap = function_exists( 'get_sitemap_url' ) ? get_sitemap_url( 'index' ) : false;
	$name    = static function ( string $key ): string {
		return OPTION . '[' . $key . ']';
	};
	?>
	<div class="wrap">
		<h1>PageWatt</h1>
		<p><?php esc_html_e( 'Readers who agree lend a limited part of their browser\'s GPU while they read. This work builds a search by meaning for the site. Nothing runs without the consent of the reader.', 'pagewatt' ); ?></p>
		<ol>
			<li><?php echo wp_kses_post( sprintf( /* translators: %s: link to the dashboard */ __( 'Add the domain of this site at %s. Copy the verification code shown there into the field below, save, and press Verify in the dashboard.', 'pagewatt' ), '<a href="https://dashboard.pagewatt.com/" target="_blank" rel="noopener">dashboard.pagewatt.com</a>' ) ); ?></li>
			<li><?php esc_html_e( 'Copy the site id shown in the dashboard into the field below and save.', 'pagewatt' ); ?></li>
			<?php if ( $sitemap ) : ?>
				<li><?php esc_html_e( 'In the dashboard, build a search index from this sitemap:', 'pagewatt' ); ?> <code><?php echo esc_html( $sitemap ); ?></code></li>
			<?php else : ?>
				<li><?php esc_html_e( 'In the dashboard, build a search index from the sitemap of the site. The sitemap of WordPress is off, for example because search engines are discouraged or an SEO plugin provides another one.', 'pagewatt' ); ?></li>
			<?php endif; ?>
			<li><?php esc_html_e( 'Add the search box to a page with the shortcode', 'pagewatt' ); ?> <code>[pagewatt_search]</code>.</li>
		</ol>
		<form method="post" action="options.php">
			<?php settings_fields( OPTION ); ?>
			<table class="form-table" role="presentation">
				<tr>
					<th scope="row"><label for="pagewatt-verify"><?php esc_html_e( 'Verification code', 'pagewatt' ); ?></label></th>
					<td><input id="pagewatt-verify" class="regular-text code" name="<?php echo esc_attr( $name( 'verify' ) ); ?>" value="<?php echo esc_attr( $s['verify'] ); ?>" placeholder="pagewatt-verify=…">
					<p class="description"><?php esc_html_e( 'Served at /.well-known/pagewatt-verify.txt. This requires permalinks other than "Plain".', 'pagewatt' ); ?></p></td>
				</tr>
				<tr>
					<th scope="row"><label for="pagewatt-site"><?php esc_html_e( 'Site id', 'pagewatt' ); ?></label></th>
					<td><input id="pagewatt-site" class="regular-text code" name="<?php echo esc_attr( $name( 'site' ) ); ?>" value="<?php echo esc_attr( $s['site'] ); ?>">
					<p class="description"><?php esc_html_e( 'If it is empty, the plugin adds nothing to the site.', 'pagewatt' ); ?></p></td>
				</tr>
				<tr>
					<th scope="row"><label for="pagewatt-cap"><?php esc_html_e( 'Largest share of the GPU used, in percent', 'pagewatt' ); ?></label></th>
					<td><input id="pagewatt-cap" type="number" min="5" max="100" name="<?php echo esc_attr( $name( 'cap' ) ); ?>" value="<?php echo esc_attr( (string) $s['cap'] ); ?>">
					<p class="description"><?php esc_html_e( 'Readers see this value before they accept. Work on the processor is always limited to 30%.', 'pagewatt' ); ?></p></td>
				</tr>
				<tr>
					<th scope="row"><label for="pagewatt-position"><?php esc_html_e( 'Position of the request', 'pagewatt' ); ?></label></th>
					<td><select id="pagewatt-position" name="<?php echo esc_attr( $name( 'position' ) ); ?>">
						<?php
						$labels = array(
							'bottom-right' => __( 'Bottom right', 'pagewatt' ),
							'bottom-left'  => __( 'Bottom left', 'pagewatt' ),
							'bottom'       => __( 'Bar at the bottom', 'pagewatt' ),
							'top'          => __( 'Bar at the top', 'pagewatt' ),
							'center'       => __( 'Center of the page', 'pagewatt' ),
						);
						foreach ( $labels as $value => $label ) {
							printf( '<option value="%s"%s>%s</option>', esc_attr( $value ), selected( $s['position'], $value, false ), esc_html( $label ) );
						}
						?>
					</select></td>
				</tr>
				<tr>
					<th scope="row"><label for="pagewatt-job"><?php esc_html_e( 'Search index', 'pagewatt' ); ?></label></th>
					<td><input id="pagewatt-job" class="regular-text code" name="<?php echo esc_attr( $name( 'job' ) ); ?>" value="<?php echo esc_attr( $s['job'] ); ?>">
					<p class="description"><?php esc_html_e( '"latest" for the newest index of the site, or a job id.', 'pagewatt' ); ?></p></td>
				</tr>
				<tr>
					<th scope="row"><?php esc_html_e( 'Link in the footer', 'pagewatt' ); ?></th>
					<td><label><input type="checkbox" value="1" name="<?php echo esc_attr( $name( 'link' ) ); ?>"<?php checked( $s['link'], 1 ); ?>> <?php esc_html_e( 'Show a "Lend compute" link, so that readers who refused can change their mind', 'pagewatt' ); ?></label></td>
				</tr>
			</table>
			<?php submit_button(); ?>
		</form>
	</div>
	<?php
}

/** Suggested text for the privacy policy of the site (Settings, Privacy). */
add_action(
	'admin_init',
	static function (): void {
		if ( function_exists( 'wp_add_privacy_policy_content' ) ) {
			wp_add_privacy_policy_content( 'PageWatt', wp_kses_post( '<p>' . __( 'This site uses PageWatt. Readers who agree lend a limited part of the computing power of their device while they read. Their browser then downloads an AI model from Hugging Face and exchanges tasks and results with pagewatt.com, under a random key kept in the browser. The script of PageWatt is loaded from cdn.pagewatt.com on public pages. The choice can be changed at any time.', 'pagewatt' ) . ' <a href="https://pagewatt.com/privacy/">pagewatt.com/privacy</a></p>' ) );
		}
	}
);
