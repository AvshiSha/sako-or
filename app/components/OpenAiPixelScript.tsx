import {
  OPENAI_PIXEL_ID,
  OPENAI_PIXEL_SDK_URL,
  isOpenAiPixelDebugEnabled,
  isOpenAiPixelConsentRequired,
} from '@/lib/openai-pixel-config'

/**
 * The OpenAI Ads Measurement Pixel bootstrap, inline in <head>.
 *
 * A server-rendered inline <script> rather than next/script or a `useEffect`,
 * because all three of the Pixel's jobs want to happen before the page does
 * anything else: install `window.oaiq` so nothing measured during hydration is
 * lost, start the async SDK download, and capture the `oppref` landing
 * parameter from the URL the shopper actually arrived on. A `useEffect` install
 * would run after hydration and after the first client-side navigation could
 * already have rewritten the URL.
 *
 * Rendered exactly once per document: this sits in `RootShell`'s <head>, and
 * RootShell is rendered by whichever of the two root layouts owns the route
 * (`app/(site)/[lng]/layout.tsx` for the storefront, `app/(unlocalized)/layout.tsx`
 * for the payment callbacks, admin, preview and review). The snippet's own
 * `if (w.oaiq) return;` guard is kept as the belt-and-braces half of that, so a
 * second copy appearing anywhere cannot re-initialise the pixel.
 *
 * Consent is **granted** here, before `init`, which puts the Pixel on the same
 * tier as the Meta Pixel — `lib/facebookPixel.ts` loads unconditionally on the
 * grounds that the cookie notice informs rather than gates. See
 * `isOpenAiPixelConsentRequired` for the decision and for the env var that
 * moves the Pixel to the deferred Google Tag Manager tier instead.
 *
 * Set either way, and always before `init`: the docs require that ordering when
 * consent is gated, and explicitly granting is not the same as leaving it
 * unset. Granting at init is also what makes the `oppref` capture certain —
 * a denied pixel writes no `__oppref` / `__obref` cookie at all, and the docs
 * do not say whether a later grant re-reads the landing URL.
 *
 * Note for the day this site grows a Content-Security-Policy (it has none
 * today): an inline snippet needs the response nonce or its hash on
 * `script-src`. See OPENAI_PIXEL_CSP_SOURCES in lib/openai-pixel-config.ts.
 */
export default function OpenAiPixelScript() {
  const consent = isOpenAiPixelConsentRequired() ? 'false' : 'true'

  const snippet = `
(function(w,d,s,u){
  if(w.oaiq)return;
  var q=function(){q.q.push(arguments)};
  q.q=[];
  w.oaiq=q;
  var j=d.createElement(s);
  j.async=1;
  j.src=u;
  var f=d.getElementsByTagName(s)[0];
  f.parentNode.insertBefore(j,f);
  w.oaiq("consent",${consent});
  w.oaiq("init",{pixelId:${JSON.stringify(OPENAI_PIXEL_ID)},debug:${
    isOpenAiPixelDebugEnabled() ? 'true' : 'false'
  }});
})(window,document,"script",${JSON.stringify(OPENAI_PIXEL_SDK_URL)});
`.trim()

  return <script id="openai-measurement-pixel" dangerouslySetInnerHTML={{ __html: snippet }} />
}
