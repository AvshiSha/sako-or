import '../globals.css'
import { Assistant } from 'next/font/google'
import localFont from 'next/font/local'
import ClientAuthProvider from './ClientAuthProvider'
import SWRProvider from './SWRProvider'
import ChatbaseWidget from './ChatbaseWidget'
import CookieConsent from './CookieConsent'
import DeferredAnalytics from './DeferredAnalytics'
import OpenAiPixelScript from './OpenAiPixelScript'
import OpenAiPixelClient from './OpenAiPixelClient'
import TikTokPixelScript from './TikTokPixelScript'
import TikTokPixelClient from './TikTokPixelClient'
import { ToastProvider } from './Toast'
import { Analytics } from '@vercel/analytics/next'
import { SpeedInsights } from '@vercel/speed-insights/next'
import { buildAbsoluteUrl } from '@/lib/seo'

// 'hebrew' has to be listed even though `he` is the default locale: next/font
// only emits a <link rel="preload"> for the subsets named here. With 'latin'
// alone the Hebrew face was still defined but never preloaded, so under
// display:'optional' it routinely lost the ~100ms block period and the whole
// Hebrew storefront rendered in the Arial-based fallback instead of Assistant.
// Which of the two won was a per-machine race, so text metrics - and therefore
// the width of the centred nav items - differed between visitors and between
// loads. Preloading both subsets makes the outcome deterministic.
const assistant = Assistant({ subsets: ['hebrew', 'latin'], display: 'optional', variable: '--assistant' })

// Ploni DL 1.1 AAA - the primary face of the SAKO OR - Update design system.
// Only the four weights the design system actually calls for are declared here;
// ultralight/light/medium/ultrabold are converted and sitting in app/fonts so a
// fifth weight is a one-line change, but an unused weight is ~58KB we would be
// asking every visitor to pay for.
//
// preload is off and display is 'swap' on purpose, and the two go together. The
// rebuilt screens are landing section by section, so for now most pages use no
// Ploni at all - preloading 232KB of it on every route would be a straight
// regression on a storefront this careful about CLS. 'swap' then guarantees the
// brand face does appear on the sections that do opt in, rather than losing a
// block-period race the way Assistant did under 'optional'. adjustFontFallback
// matches Arial's metrics to Ploni's so that swap costs little layout shift.
// When the redesign is complete and <body> moves to font-sans, flip preload to
// true and drop the fallback of the body className below.
const ploni = localFont({
  src: [
    { path: '../fonts/ploni-regular-aaa.woff2', weight: '400', style: 'normal' },
    { path: '../fonts/ploni-demibold-aaa.woff2', weight: '600', style: 'normal' },
    { path: '../fonts/ploni-bold-aaa.woff2', weight: '700', style: 'normal' },
    { path: '../fonts/ploni-black-aaa.woff2', weight: '900', style: 'normal' },
  ],
  variable: '--ploni',
  display: 'swap',
  preload: false,
  adjustFontFallback: 'Arial',
})

/**
 * Everything that used to live inside the single root layout's <head> and
 * <body>: fonts, analytics, auth, the cookie banner and the accessibility
 * widget.
 *
 * It stops short of <html> on purpose. There are now two root layouts - one
 * per route group - because <html lang> and <html dir> have to reflect the
 * [lng] route param, and a layout can only read params for segments at or
 * below itself. A single app/layout.tsx sits above [lng] and therefore cannot
 * know the locale, which is why every page used to ship without a lang or dir
 * attribute at all. Each root layout renders its own <html> and delegates the
 * rest here so the two cannot drift apart.
 */
export default function RootShell({
  children,
  lng = 'he',
}: {
  children: React.ReactNode
  // Only the toast region's close label needs this; the unlocalized group omits
  // it, which matches the lang="he" its own <html> already sets.
  lng?: string
}) {
  const accessibilityKey = process.env.NEXT_PUBLIC_ACCESSIBILITY_KEY || ''
  const accessibilityPolicyUrl = buildAbsoluteUrl('en/accessibility')

  return (
    <>
      <head>
        <link rel="preconnect" href="https://firebasestorage.googleapis.com" />
        <link rel="dns-prefetch" href="https://firebasestorage.googleapis.com" />
        {/* OpenAI Ads Measurement Pixel. First script in the head on purpose:
            it has to install window.oaiq before anything can measure, and it
            reads the `oppref` attribution parameter off the landing URL, which
            a client-side navigation can replace. One installation per document
            — this is the only place it is rendered, and both root layouts go
            through RootShell. */}
        <OpenAiPixelScript />
        {/* TikTok Pixel base code. Also in the head, and for the same reasons:
            window.ttq has to exist before anything can measure, and the
            ttq.page() inside it has to see the landing URL. One installation
            per document — this is the only place it is rendered. The SDK's own
            HistoryObserver reports every client-side navigation after that, so
            nothing else on the site calls ttq.page(). */}
        <TikTokPixelScript />
      </head>
      {/* Both font custom properties are exposed on <body> so any subtree can opt
          into Ploni with font-ploni. The rendered default stays Assistant via
          font-assistant until the redesigned screens are in; swapping that one
          utility to font-sans flips the whole storefront to Ploni. */}
      <body
        className={`${ploni.variable} ${assistant.variable} font-assistant`}
        suppressHydrationWarning
      >
        <script
          dangerouslySetInnerHTML={{
            __html: `
(function stripExtensionHydrationMismatch() {
  function strip() {
    try {
      var all = document.querySelectorAll ? document.querySelectorAll('[class*="vp-"], [data-vp-has-lh], [style*="--vp-base-"], [id="_vp_speechIndicator"], ._vp_speechIndicator') : [];
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (el.classList && el.classList.contains('vp-font-scaled')) el.classList.remove('vp-font-scaled');
        if (el.removeAttribute) el.removeAttribute('data-vp-has-lh');
        if (el.style && el.style.removeProperty) {
          for (var k = el.style.length - 1; k >= 0; k--) {
            var prop = el.style[k];
            if (prop && prop.indexOf('--vp-base-') === 0) el.style.removeProperty(prop);
          }
        }
        if (el.id === '_vp_speechIndicator' || (el.classList && el.classList.contains('_vp_speechIndicator'))) {
          el.removeAttribute('id');
          if (el.classList) el.classList.remove('_vp_speechIndicator');
          el.setAttribute('hidden', 'true');
        }
      }
    } catch (e) {}
  }
  function runStripAndSchedule() {
    strip();
    if (window.__vpStripDone) return;
    window.__vpStripCount = (window.__vpStripCount || 0) + 1;
    if (window.__vpStripCount > 60) { window.__vpStripDone = true; return; }
    setTimeout(runStripAndSchedule, 50);
  }
  if (document.body) runStripAndSchedule();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runStripAndSchedule);
  } else {
    runStripAndSchedule();
  }
  if (typeof MutationObserver !== 'undefined' && document.body) {
    var obs = new MutationObserver(function() {
      if (window.__vpStripDone) return;
      strip();
    });
    var startObs = function() {
      if (!document.body || window.__vpStripObserving) return;
      window.__vpStripObserving = true;
      obs.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-vp-has-lh', 'id', 'hidden'], subtree: true, childList: true });
      setTimeout(function() { try { obs.disconnect(); } catch (e) {} }, 2500);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startObs);
    else startObs();
  }
})();
            `.trim(),
          }}
        />
        <noscript>
          <iframe
            src="https://www.googletagmanager.com/ns.html?id=GTM-T6QKL299"
            height="0"
            width="0"
            style={{display:'none',visibility:'hidden'}}
          />
        </noscript>
        <SWRProvider>
          <ClientAuthProvider>
            {/* One toast region for the whole app. Mounted here rather than in
                the storefront layout so the unlocalized group - admin, preview,
                the review flow - gets it too. */}
            <ToastProvider lng={lng}>
              <DeferredAnalytics />
              {/* Measurement consent for the OpenAI Pixel (same cookie-notice
                  gate DeferredAnalytics uses for GTM) and `page_viewed` for the
                  initial document and every client-side navigation. */}
              <OpenAiPixelClient />
              {/* Measurement consent for the TikTok Pixel. A no-op on the
                  shipping tier, where the pixel never holds consent — see
                  isTikTokPixelConsentRequired. */}
              <TikTokPixelClient />
              <CookieConsent />
              {children}
            </ToastProvider>
          </ClientAuthProvider>
        </SWRProvider>

        <script
          dangerouslySetInnerHTML={{
            __html: `
window.args = {
	sitekey   : ` + JSON.stringify(accessibilityKey) + `,
	position  : 'Left',
	container : '',
	icon : '',
	access : 'https://vee-crm.com',
	styles : {
		/* #11110f is the design system's ink-900 - the same value surface-dark,
		   text-primary and btn-primary-bg resolve to. VEE's config is a plain JS
		   object injected before its script loads, so it cannot read a CSS custom
		   property; the hex is duplicated here on purpose. If ink-900 ever moves,
		   these three keys and the toggler rule in globals.css move with it. */
		primary_color: '#11110f',
		secondary_color: '#b586ff',
		background_color: '#11110f',
		primary_text_color: '#636363',
		headers_text_color: '#105675',
		primary_font_size: 14,
		slider_left_color:  '#b586ff',
		slider_right_color:  '#177fab',
		icon_vertical_position: 'bottom',
		icon_offset_top: 0,
		icon_offset_bottom: 120,
		highlight_focus_color: '#177fab',
		toggler_icon_color: '#ffffff',
	},
	links : {
		acc_policy: ` + JSON.stringify(accessibilityPolicyUrl) + `,
		additional_link: 'https://vee.co.il/pricing/'
	},
	options : {
		open: false,
		aaa: false,
		hide_tablet: false,
		hide_mobile: false,
		button_size_tablet: 44,
		button_size_mobile: 34,
		position_tablet: 'Left',
		position_mobile: 'Left',
		icon_vertical_position_tablet: 'bottom',
		icon_vertical_position_mobile: 'bottom',
		icon_offset_top_tablet: 0,
		icon_offset_bottom_tablet: 120,
		icon_offset_top_mobile: 0,
		icon_offset_bottom_mobile: 120,
		keyboard_shortcut: true,
		disable_headings: true,
		hide_purchase_link: false,
		display_checkmark_icon: false,
		active_toggler_color: '#11110f'
	},
	exclude : []
};

(function(doc, head, body){
	function loadAccessibilityWidget() {
		if (window.__veeWidgetLoaded) return;
		window.__veeWidgetLoaded = true;
		var embed = doc.createElement('script');
		embed.src = window.args['access'] + '/js/';
		embed.defer = true;
		embed.crossOrigin = 'anonymous';
		embed.setAttribute('data-cfasync', true );
		body? body.appendChild(embed) : head.appendChild(embed);
	}
	// Defer until interaction so VEE font/DOM injections do not shift layout during load (CLS).
	var signals = ['scroll', 'pointerdown', 'keydown'];
	for (var i = 0; i < signals.length; i++) {
		window.addEventListener(signals[i], loadAccessibilityWidget, { once: true, passive: true });
	}
	// Fallback for keyboard-only users who do not scroll before the timeout.
	setTimeout(loadAccessibilityWidget, 15000);
})(document, document.head, document.body);
            `
          }}
        />

        <Analytics mode="production" />
        <SpeedInsights />

        {/* Last thing in <body>, as Chatbase's install instructions require. */}
        <ChatbaseWidget />
      </body>
    </>
  )
}
