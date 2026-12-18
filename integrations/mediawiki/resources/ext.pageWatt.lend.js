/**
 * The footer's "Lend compute" link: starts the PageWatt runner, which shows its meter
 * (with Pause and Stop) at once. A click on the link is the reader's own choice.
 */
$( function () {
	$( document ).on( 'click', '.pagewatt-lend', function ( e ) {
		e.preventDefault();
		if ( window.PageWatt ) {
			window.PageWatt.start();
		}
	} );
} );
