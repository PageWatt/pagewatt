/**
 * The footer's "Lend compute" link: shows the PageWatt banner again, even after the reader chose
 * "No thanks" or Stop (runner.js handles these links itself; this covers older copies of runner.js).
 */
$( function () {
	$( document ).on( 'click', '.pagewatt-lend', function ( e ) {
		e.preventDefault();
		if ( window.PageWatt ) {
			( window.PageWatt.ask || window.PageWatt.start )();
		}
	} );
} );
