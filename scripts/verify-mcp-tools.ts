/**
 * Verification of the authenticated MCP tool surface.
 *
 * Mints a short-lived access token directly through the store -- skipping the
 * email-OTP consent screen, which needs a human and an inbox -- and then drives
 * the real MCP protocol over HTTP with it. This is what proves the access
 * boundaries hold with a *valid* credential in hand, which is the case the
 * unit tests cannot reach: they check the allowlists as functions, this checks
 * that the server actually consults them.
 *
 * Reads are run by default and touch nothing. The write cases are opt-in
 * because they create a real (private, unpublished) draft in Firestore; the
 * script deletes what it created, and says so either way.
 *
 * Usage:
 *   npm run build && MCP_ENABLED=true npm start -- -p 3100     # terminal 1
 *   npx tsx scripts/verify-mcp-tools.ts                        # terminal 2
 *   npx tsx scripts/verify-mcp-tools.ts --write                # include writes
 *
 * Env:
 *   MCP_VERIFY_BASE_URL   default http://127.0.0.1:3100
 *   MCP_VERIFY_EMAIL      a configured content editor (must satisfy
 *                         MCP_CONTENT_EDITOR_EMAILS *and* users.role)
 */

import 'dotenv/config'

const BASE = (process.env.MCP_VERIFY_BASE_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, '')
const WRITE = process.argv.includes('--write')

/** Kept in one place so adding a tool fails in exactly one assertion, not three. */
const EXPECTED_TOOL_COUNT = 9

let passed = 0
let failed = 0
let skipped = 0

function pass(label: string, detail?: string) {
  passed++
  console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ''}`)
}
function fail(label: string, detail: string) {
  failed++
  console.error(`  FAIL  ${label} — ${detail}`)
}
function skip(label: string, why: string) {
  skipped++
  console.log(`  SKIP  ${label} — ${why}`)
}
function section(name: string) {
  console.log(`\n${name}`)
}
function expect(condition: unknown, message: string): void {
  if (!condition) throw new Error(message)
}
/**
 * A solid-colour PNG of a given size, for the image-dimension cases.
 *
 * Generated rather than checked in as base64 constants: the interesting part is
 * the dimensions, and a handful of fixtures would be a handful of opaque blobs
 * nobody could tell apart. Noise is drawn into it so the encoder cannot
 * collapse every size to the same few bytes, which would make the
 * content-addressed store treat them as one image.
 */
async function makePng(width: number, height: number): Promise<Buffer> {
  const sharpLib = (await import('sharp')).default
  const pixels = Buffer.alloc(width * height * 3)
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 31 + width * 7 + height) % 251
  return sharpLib(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

/**
 * The page's rendered markup, with the RSC payload removed.
 *
 * Necessary, and the reason is a trap worth writing down: the collection page
 * passes the **entire category list** to its client component, so Next embeds
 * every category's seoTitle, seoContent and contentTitle -- in both languages --
 * inside the `self.__next_f.push(...)` scripts of every collection page. A
 * plain `html.includes(text)` therefore matches copy that is nowhere on the
 * screen, and said the Hebrew editorial block was rendering on the English
 * page when it was not. Stripping the scripts cuts 1.5 MB of HTML down to the
 * 460 KB a crawler actually reads.
 */
function renderedMarkup(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '')
}

async function fetchRendered(url: string): Promise<string> {
  const response = await fetch(url)
  expect(response.ok, `GET ${url} returned ${response.status}`)
  return renderedMarkup(await response.text())
}

async function check(label: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn()
    pass(label, detail || undefined)
  } catch (error) {
    fail(label, error instanceof Error ? error.message : String(error))
  }
}

// ── MCP client ─────────────────────────────────────────────────────────────

interface ToolOutcome {
  ok: boolean
  errorCode?: string
  errors?: string[]
  warnings?: string[]
  contentId?: string
  status?: string
  updatedAt?: string
  created?: boolean
  url?: string
  publishAt?: string
  data?: unknown
  rawText: string
}

/**
 * A minimal MCP client that speaks both protocol revisions.
 *
 * The distinction is not cosmetic and cost real debugging time, so it is
 * written down here:
 *
 *   - **2026-07-28 (modern, stateless).** No `initialize` handshake at all.
 *     Every request must instead carry a per-request `_meta` envelope naming
 *     the protocol version and the client. Sending `initialize` with a modern
 *     `MCP-Protocol-Version` header is a contradiction and the server rejects
 *     it with -32020.
 *   - **2025-06-18 (legacy).** The familiar `initialize` handshake, and the
 *     `MCP-Protocol-Version` header must be absent or name a 2025 revision.
 *
 * mcp-handler v2 serves the modern revision natively and keeps a compatibility
 * layer for the legacy one. Both are exercised, because which one ChatGPT
 * negotiates is its choice, not ours.
 */
const MODERN_PROTOCOL = '2026-07-28'
const LEGACY_PROTOCOL = '2025-06-18'

const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo'
const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'

const CLIENT_INFO = { name: 'verify-mcp-tools', version: '1.0.0' }

/** Joining tool content blocks for display. */
const NEWLINE = '\n'

class McpClient {
  private id = 0

  constructor(
    private readonly token: string,
    private readonly mode: 'modern' | 'legacy' = 'modern'
  ) {}

  private async rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.token}`,
    }

    let body: Record<string, unknown>
    if (this.mode === 'modern') {
      headers['MCP-Protocol-Version'] = MODERN_PROTOCOL
      // The stateless revision requires the method -- and, for tools/call, the
      // tool name -- in headers as well as the body, so an intermediary can
      // route and authorize without parsing JSON. The server rejects a
      // mismatch or an absence with -32020.
      headers['Mcp-Method'] = method
      const toolName = params?.name
      if (typeof toolName === 'string') headers['Mcp-Name'] = toolName
      body = {
        jsonrpc: '2.0',
        id: ++this.id,
        method,
        params: {
          ...(params ?? {}),
          // All three keys are required on every modern request. The server
          // rejects a partial envelope with -32602, which is correct per spec
          // and was how this client's framing got caught.
          _meta: {
            [META_PROTOCOL_VERSION]: MODERN_PROTOCOL,
            [META_CLIENT_INFO]: CLIENT_INFO,
            [META_CLIENT_CAPABILITIES]: {},
          },
        },
      }
    } else {
      body = { jsonrpc: '2.0', id: ++this.id, method, ...(params ? { params } : {}) }
    }

    const response = await fetch(`${BASE}/api/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })

    if (response.status === 401) throw new Error('401 Unauthorized')

    // Read the body exactly once: a Response body cannot be consumed twice, and
    // reading it inside an error message after parsing is a silent test bug.
    const text = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${method}: ${text.slice(0, 400)}`)

    // Streamable HTTP may answer as SSE even for a single response.
    const payload =
      text.startsWith('event:') || text.startsWith('data:')
        ? JSON.parse(
            text
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim())
              .join('')
          )
        : JSON.parse(text)

    if (payload.error) throw new Error(`JSON-RPC error: ${JSON.stringify(payload.error)}`)
    return payload.result
  }

  /** Legacy handshake only. The modern revision has none. */
  async initializeLegacy(): Promise<unknown> {
    return this.rpc('initialize', {
      protocolVersion: LEGACY_PROTOCOL,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    })
  }

  /** The modern equivalent of initialize: server identity without a handshake. */
  async discover(): Promise<unknown> {
    return this.rpc('server/discover')
  }

  async listTools(): Promise<Array<{ name: string; annotations?: Record<string, unknown> }>> {
    const result = (await this.rpc('tools/list')) as {
      tools: Array<{ name: string; annotations?: Record<string, unknown> }>
    }
    return result.tools
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const result = (await this.rpc('tools/call', { name, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>
      structuredContent?: Record<string, unknown>
      isError?: boolean
    }
    const rawText = result.content?.map((c) => c.text ?? '').join(NEWLINE) ?? ''
    return { ...(result.structuredContent as object), rawText } as ToolOutcome
  }
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log(`Verifying MCP tools at ${BASE}\n${'='.repeat(60)}`)

  const email = process.env.MCP_VERIFY_EMAIL
  if (!email) {
    console.error(
      '\nMCP_VERIFY_EMAIL is required: the address of a configured content editor.\n' +
        'It must be listed in MCP_CONTENT_EDITOR_EMAILS and carry users.role = CONTENT_EDITOR.'
    )
    process.exit(1)
  }

  // Imported lazily so the script can report a clean error above before
  // firebase-admin and Prisma are initialized.
  const { resolveContentRole } = await import('@/lib/server/content-role')
  const { issueTokens } = await import('@/lib/mcp/oauth/store')
  const { getResourceIdentifier } = await import('@/lib/mcp/oauth/config')

  const role = await resolveContentRole(email)
  if (!role) {
    console.error(
      `\n${email} is not an authorized content editor.\n` +
        'Both conditions must hold:\n' +
        '  1. MCP_CONTENT_EDITOR_EMAILS contains it, and\n' +
        '  2. its Prisma users.role is CONTENT_EDITOR.'
    )
    process.exit(1)
  }
  console.log(`Acting as ${role.email}`)

  const readWrite = await issueTokens({
    email: role.email,
    clientId: 'mcp_verification_script',
    scopes: ['content:read', 'content:write'],
    resource: getResourceIdentifier(),
    withRefresh: false,
  })
  const readOnly = await issueTokens({
    email: role.email,
    clientId: 'mcp_verification_script',
    scopes: ['content:read'],
    resource: getResourceIdentifier(),
    withRefresh: false,
  })

  const rw = new McpClient(readWrite.accessToken)
  const ro = new McpClient(readOnly.accessToken)

  let createdId: string | null = null
  let collectionId: string | null = null
  /** Storage paths this run uploaded, so the bucket is left as it was found. */
  const uploadedPaths = new Set<string>()
  /**
   * The category documents the SEO cases write to, exactly as they were found.
   *
   * These are real production categories with real live pages on them -- there
   * is no fixture category to edit and creating one would be a worse thing to
   * do to the storefront than editing one for a few seconds. Every field the
   * cases touch is snapshotted here before the first write and restored in the
   * `finally` block, including `updatedAt` (which the sitemap publishes as
   * lastModified) and the two provenance fields the MCP path stamps.
   */
  const categorySnapshots = new Map<string, Record<string, unknown>>()

  try {
    // ── Protocol ──────────────────────────────────────────────────────────
    section('Protocol')

    await check('the modern stateless revision answers server/discover', async () => {
      const result = (await rw.discover()) as {
        supportedVersions?: string[]
        instructions?: string
        _meta?: Record<string, { name?: string }>
      }
      // In the 2026-07-28 revision serverInfo rides in the `_meta` envelope
      // rather than at the top level, which is where the legacy `initialize`
      // result puts it.
      const serverName = result._meta?.['io.modelcontextprotocol/serverInfo']?.name
      expect(
        result.supportedVersions?.includes(MODERN_PROTOCOL),
        `server does not advertise ${MODERN_PROTOCOL}: ${JSON.stringify(result.supportedVersions)}`
      )
      expect(serverName === 'sako-or-seo-content', `unexpected server "${serverName}"`)
      expect(Boolean(result.instructions), 'the server instructions should be advertised')
      return `${MODERN_PROTOCOL}: ${serverName}`
    })

    await check('the legacy 2025 handshake also works (compatibility layer)', async () => {
      // Which revision ChatGPT negotiates is its choice, so both must work.
      const legacy = new McpClient(readWrite.accessToken, 'legacy')
      const result = (await legacy.initializeLegacy()) as {
        serverInfo?: { name?: string }
        protocolVersion?: string
        instructions?: string
      }
      expect(
        result.serverInfo?.name === 'sako-or-seo-content',
        `unexpected server ${JSON.stringify(result.serverInfo)}`
      )
      expect(Boolean(result.instructions), 'the server instructions should be advertised')
      const tools = await legacy.listTools()
      expect(tools.length === EXPECTED_TOOL_COUNT, `legacy tools/list returned ${tools.length}`)
      return `${result.protocolVersion}: ${tools.length} tools`
    })

    let tools: Array<{ name: string; annotations?: Record<string, unknown> }> = []

    await check('exactly the expected nine tools are exposed', async () => {
      tools = await rw.listTools()
      const names = tools.map((t) => t.name).sort()
      const expected = [
        'create_blog_draft',
        'get_content',
        'list_product_collections',
        'schedule_blog_post',
        'search_content',
        'unschedule_blog_post',
        'update_blog_content',
        'update_category_seo',
        'upload_article_image',
      ]
      expect(
        expected.length === EXPECTED_TOOL_COUNT,
        'EXPECTED_TOOL_COUNT and this list disagree'
      )
      expect(
        JSON.stringify(names) === JSON.stringify(expected),
        `got ${JSON.stringify(names)}`
      )
      return names.join(', ')
    })

    await check('no tool exists for products, orders, users or raw queries', async () => {
      // `list_product_collections` is the one tool whose name contains a
      // forbidden word, and it is exempted by name rather than by loosening the
      // substring check: it reads which collections exist and how many live
      // products each holds, and nothing else in this surface may mention a
      // product at all. Exempting the word instead of the tool would let a
      // future `update_product_price` through.
      const names = tools.map((t) => t.name).filter((n) => n !== 'list_product_collections')
      for (const forbidden of [
        'query',
        'sql',
        'firestore',
        'exec',
        'fetch',
        'http',
        'product',
        'order',
        'customer',
        'user',
        'coupon',
        'price',
        'stock',
        'inventory',
        'settings',
        'deploy',
        'publish_blog_post',
      ]) {
        expect(
          !names.some((n) => n.toLowerCase().includes(forbidden)),
          `a tool name contains "${forbidden}": ${names.join(', ')}`
        )
      }
      return 'none of the forbidden shapes present'
    })

    await check('only the three read tools are marked read-only', async () => {
      // readOnlyHint is what makes ChatGPT prompt for confirmation; a write tool
      // wrongly marked read-only would be applied without asking.
      const readOnlyNames = tools
        .filter((t) => t.annotations?.readOnlyHint === true)
        .map((t) => t.name)
        .sort()
      expect(
        JSON.stringify(readOnlyNames) ===
          JSON.stringify(['get_content', 'list_product_collections', 'search_content']),
        `got ${JSON.stringify(readOnlyNames)}`
      )
      return readOnlyNames.join(', ')
    })

    // ── Reads ─────────────────────────────────────────────────────────────
    section('Reads')

    await check('search_content returns only permitted content types', async () => {
      const result = await rw.call('search_content', {})
      expect(result.ok, `search failed: ${result.rawText}`)
      const data = result.data as { results: Array<{ contentType: string }> }
      for (const hit of data.results) {
        expect(
          ['blog_article', 'category'].includes(hit.contentType),
          `unexpected content type ${hit.contentType}`
        )
      }
      return `${data.results.length} result(s)`
    })

    await check('search_content rejects an unpermitted content type', async () => {
      const result = await rw.call('search_content', { contentTypes: ['products'] })
      expect(!result.ok, 'should have been rejected')
      return result.errorCode ?? 'rejected'
    })

    await check('get_content rejects an unpermitted content type', async () => {
      for (const contentType of ['product', 'order', 'user', 'coupon', 'campaign']) {
        const result = await rw.call('get_content', { contentType, contentId: 'anything' })
        expect(!result.ok, `${contentType} should have been rejected`)
      }
      return 'product, order, user, coupon, campaign all refused'
    })

    await check('get_content on an id from another collection is NOT_FOUND, not a leak', async () => {
      // A real product id, fetched from the public API, asked for as an article.
      const products = await fetch(`${BASE}/api/products?limit=1`).then(
        (r) => (r.ok ? r.json() : null),
        () => null
      )
      const productId =
        (Array.isArray(products) ? products[0]?.id : products?.products?.[0]?.id) ?? 'unknown-id'

      const result = await rw.call('get_content', {
        contentType: 'blog_article',
        contentId: String(productId),
      })
      expect(!result.ok, 'a product id must not resolve as an article')
      expect(result.errorCode === 'NOT_FOUND', `expected NOT_FOUND, got ${result.errorCode}`)
      const serialized = JSON.stringify(result)
      expect(!/price|sku|stock|inventory/i.test(serialized), 'the response leaked product data')
      return `product id ${String(productId).slice(0, 12)}… → NOT_FOUND`
    })

    await check('a category read exposes no structural or commercial fields', async () => {
      const search = await rw.call('search_content', { contentTypes: ['category'] })
      const hits = (search.data as { results: Array<{ contentId: string }> }).results
      if (hits.length === 0) return 'no categories to read'

      const result = await rw.call('get_content', {
        contentType: 'category',
        contentId: hits[0].contentId,
      })
      expect(result.ok, `read failed: ${result.rawText}`)
      const fields = (result.data as { fields: Record<string, unknown> }).fields
      for (const forbidden of ['isEnabled', 'sortOrder', 'parentId', 'banners', 'merchandising']) {
        expect(!(forbidden in fields), `${forbidden} was returned`)
      }
      return `returned: ${Object.keys(fields).sort().join(', ')}`
    })

    // ── Scope enforcement ─────────────────────────────────────────────────
    // ── Product collections ───────────────────────────────────────────────
    section('Product collections')

    await check('list_product_collections returns ids, both locales and a live count', async () => {
      const result = await rw.call('list_product_collections', { query: 'boots' })
      expect(result.ok, `list failed: ${result.rawText}`)
      const data = result.data as {
        results: Array<{
          collectionId: string
          categoryIds: string[]
          path: string
          title: { he: string; en: string }
          urls: { he: string; en: string }
          liveProducts?: number | string
        }>
      }
      expect(data.results.length > 0, 'no collection matched "boots"')

      const boots = data.results.find((c) => c.path === 'women/shoes/boots')
      expect(Boolean(boots), `women/shoes/boots not in ${data.results.map((c) => c.path).join(', ')}`)
      expect(Boolean(boots!.title.he), 'the Hebrew title is empty')
      expect(Boolean(boots!.title.en), 'the English title is empty')
      expect(boots!.urls.he.includes('/he/collection/women/shoes/boots'), `bad he URL: ${boots!.urls.he}`)
      expect(boots!.urls.en.includes('/en/collection/women/shoes/boots'), `bad en URL: ${boots!.urls.en}`)

      // The chain, not the id. This is the field the storefront queries on, and
      // a leaf id alone would select nothing.
      expect(
        boots!.categoryIds.length === 3 &&
          boots!.categoryIds[boots!.categoryIds.length - 1] === boots!.collectionId,
        `expected a 3-link chain ending at the leaf, got ${JSON.stringify(boots!.categoryIds)}`
      )
      collectionId = boots!.collectionId
      return `${boots!.path} (${boots!.title.he} / ${boots!.title.en}), ${boots!.liveProducts} live products`
    })

    await check('a Hebrew query finds the same collection', async () => {
      const result = await rw.call('list_product_collections', { query: 'מגפיים' })
      expect(result.ok, `list failed: ${result.rawText}`)
      const data = result.data as { results: Array<{ collectionId: string; path: string }> }
      expect(
        data.results.some((c) => c.collectionId === collectionId),
        `Hebrew search missed it: ${data.results.map((c) => c.path).join(', ')}`
      )
      return `matched ${data.results.length} collection(s)`
    })

    await check('the collection listing carries no product detail', async () => {
      // Only a count crosses this boundary. A name, price or stock level here
      // would be a product read surface that nothing asked for.
      const result = await rw.call('list_product_collections', {})
      const raw = JSON.stringify(result.data)
      for (const leaked of ['price', 'sku', 'stock', 'inventory', 'salePrice', 'barcode']) {
        expect(!raw.toLowerCase().includes(leaked.toLowerCase()), `"${leaked}" appeared in the listing`)
      }
      return 'counts only'
    })

    section('Scope enforcement')

    await check('a read-only token can read', async () => {
      const result = await ro.call('search_content', {})
      expect(result.ok, `read failed with a read-only token: ${result.rawText}`)
      return 'search_content allowed'
    })

    await check('a read-only token is refused by every write tool', async () => {
      const attempts: Array<[string, Record<string, unknown>]> = [
        ['create_blog_draft', { slug: 'scope-probe' }],
        ['update_blog_content', { id: 'x', expectedUpdatedAt: 'x', title: { en: 'x' } }],
        ['update_category_seo', { id: 'x', seoTitle: { en: 'x' } }],
        ['upload_article_image', { altHe: 'x', altEn: 'x', sourceUrl: 'https://example.com/a.png' }],
        ['schedule_blog_post', { id: 'x', publishAt: '2026-12-01T09:00' }],
        ['unschedule_blog_post', { id: 'x' }],
      ]
      for (const [name, args] of attempts) {
        const result = await ro.call(name, args)
        expect(!result.ok, `${name} succeeded with a read-only token`)
        expect(
          result.errorCode === 'FORBIDDEN',
          `${name} gave ${result.errorCode} rather than FORBIDDEN`
        )
      }
      return 'all six write tools refused'
    })

    // ── Forbidden fields, with a valid write token ────────────────────────
    section('Forbidden fields (valid write token)')

    await check('update_blog_content cannot set status', async () => {
      const result = await rw.call('update_blog_content', {
        id: 'any',
        expectedUpdatedAt: 'any',
        status: 'published',
      })
      expect(!result.ok, 'should have been rejected')
      expect(
        result.errorCode === 'FORBIDDEN_FIELD',
        `expected FORBIDDEN_FIELD, got ${result.errorCode}`
      )
      return 'status refused'
    })

    await check('update_blog_content cannot set publishedAt or the audit fields', async () => {
      for (const field of ['publishedAt', 'sourceRef', 'createdBy', 'updatedBy', 'lastEditedVia']) {
        const result = await rw.call('update_blog_content', {
          id: 'any',
          expectedUpdatedAt: 'any',
          [field]: 'x',
        })
        expect(!result.ok, `${field} should have been rejected`)
        expect(result.errorCode === 'FORBIDDEN_FIELD', `${field} gave ${result.errorCode}`)
      }
      return 'all five refused'
    })

    await check('update_category_seo cannot touch structure or visibility', async () => {
      for (const field of ['isEnabled', 'slug', 'parentId', 'sortOrder', 'path', 'name', 'level']) {
        const result = await rw.call('update_category_seo', { id: 'any', [field]: 'x' })
        expect(!result.ok, `${field} should have been rejected`)
        expect(result.errorCode === 'FORBIDDEN_FIELD', `${field} gave ${result.errorCode}`)
      }
      return 'all seven refused'
    })

    await check('update_blog_content requires a conflict token', async () => {
      const result = await rw.call('update_blog_content', { id: 'any', title: { en: 'x' } })
      expect(!result.ok, 'should have been rejected')
      expect(/expectedUpdatedAt/.test(result.rawText), `unexpected message: ${result.rawText}`)
      return 'expectedUpdatedAt enforced'
    })

    await check('a featured image outside the content-media folder is refused', async () => {
      for (const url of [
        'https://firebasestorage.googleapis.com/v0/b/sako-or.firebasestorage.app/o/products%2FSKU%2Fa.jpg?alt=media',
        'https://evil.test/a.jpg',
      ]) {
        const result = await rw.call('update_blog_content', {
          id: 'any',
          expectedUpdatedAt: 'any',
          featuredImage: url,
        })
        expect(!result.ok, `${url} should have been rejected`)
      }
      return 'product media and external hosts both refused'
    })

    await check('an SSRF target is refused by upload_article_image', async () => {
      for (const sourceUrl of [
        'https://169.254.169.254/latest/meta-data/',
        'http://localhost/a.png',
        'https://10.0.0.1/a.png',
        'file:///etc/passwd',
      ]) {
        const result = await rw.call('upload_article_image', {
          altHe: 'בדיקה',
          altEn: 'probe',
          sourceUrl,
        })
        expect(!result.ok, `${sourceUrl} should have been rejected`)
      }
      return 'metadata, loopback, private and file:// all refused'
    })

    await check('upload_article_image requires alt text in both languages', async () => {
      const result = await rw.call('upload_article_image', {
        altHe: 'רק עברית',
        altEn: '',
        sourceUrl: 'https://example.com/a.png',
      })
      expect(!result.ok, 'should have been rejected')
      expect(/altEn|both/.test(result.rawText), `unexpected message: ${result.rawText}`)
      return 'both languages enforced'
    })

    await check('a Hebrew-only slug is refused with an explanation', async () => {
      const result = await rw.call('create_blog_draft', { slug: 'מגפי-חורף' })
      expect(!result.ok, 'should have been rejected')
      expect(/latin|Hebrew/i.test(result.rawText), `unexpected message: ${result.rawText}`)
      return 'explained, not silently emptied'
    })

    // ── Consent -> code -> token ──────────────────────────────────────────
    section('The full authorization chain')

    await check('consent 303s to the callback and the code exchanges for a token', async () => {
      // The exact chain that failed on the first real connection: consent
      // succeeded, a code was issued, and no token was ever requested. Every
      // other test covered the pieces either side of this join. This one walks
      // it, skipping only the emailed OTP, which needs a human inbox.
      const { createHash, randomBytes } = await import('node:crypto')
      const { registerClient, createAuthRequest, markAuthRequestVerified } = await import(
        '@/lib/mcp/oauth/store'
      )
      const { getIssuer: issuer } = await import('@/lib/mcp/oauth/config')

      const verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect'

      const client = await registerClient({
        clientName: 'chain check',
        redirectUris: [redirectUri],
      })
      const requestId = await createAuthRequest({
        clientId: client.clientId,
        redirectUri,
        state: 'chain-state',
        codeChallenge: challenge,
        scopes: ['content:read', 'content:write', 'offline_access'],
        resource: `${issuer()}/api/mcp`,
      })
      // Stands in for the emailed six-digit code.
      await markAuthRequestVerified(requestId, role.email)

      // Approve exactly as the consent page now does: a form POST.
      const approve = await fetch(`${BASE}/api/mcp/oauth/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request: requestId, decision: 'approve' }),
        redirect: 'manual',
      })
      expect(approve.status === 303, `approve should 303, got ${approve.status}`)

      const location = approve.headers.get('location') ?? ''
      const callback = new URL(location)
      expect(callback.origin === 'https://chatgpt.com', `wrong callback origin: ${callback.origin}`)
      expect(callback.searchParams.get('state') === 'chain-state', 'state was not echoed')
      const code = callback.searchParams.get('code') ?? ''
      expect(Boolean(code), 'no code on the callback URL')

      // RFC 9207. A client that sees the metadata flag refuses a response
      // without this, which is how the first two real connections died here.
      const sentIssuer = callback.searchParams.get('iss')
      expect(sentIssuer === issuer(), `iss was "${sentIssuer}", expected "${issuer()}"`)

      // Now the step that never happened in production.
      const tokenResponse = await fetch(`${BASE}/api/mcp/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: client.clientId,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      })
      const tokenRaw = await tokenResponse.text()
      expect(tokenResponse.ok, `token exchange failed ${tokenResponse.status}: ${tokenRaw.slice(0, 300)}`)
      const tokens = JSON.parse(tokenRaw) as Record<string, string>
      expect(Boolean(tokens.access_token), 'no access_token')
      expect(Boolean(tokens.refresh_token), 'offline_access should yield a refresh token')

      // And the token actually works.
      const issued = new McpClient(tokens.access_token)
      const tools = await issued.listTools()
      expect(tools.length === EXPECTED_TOOL_COUNT, `the issued token saw ${tools.length} tools`)

      // Replaying the code must fail: single use.
      const replay = await fetch(`${BASE}/api/mcp/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: client.clientId,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      })
      expect(replay.status === 400, `code replay should fail, got ${replay.status}`)

      return `303 -> code -> token -> ${tools.length} tools; replay refused`
    })

    await check('the authorization code lifetime leaves room for a real redirect', async () => {
      const { AUTH_CODE_TTL_MS } = await import('@/lib/mcp/oauth/config')
      // 60s broke the first real connection. RFC 6749 4.1.2 recommends a
      // maximum of ten minutes; anything under two is asking for the same bug.
      expect(
        AUTH_CODE_TTL_MS >= 2 * 60 * 1000 && AUTH_CODE_TTL_MS <= 10 * 60 * 1000,
        `AUTH_CODE_TTL_MS is ${AUTH_CODE_TTL_MS}ms`
      )
      return `${AUTH_CODE_TTL_MS / 1000}s`
    })

    // ── Token renewal ─────────────────────────────────────────────────────
    section('Token renewal')

    const { getIssuer } = await import('@/lib/mcp/oauth/config')
    const tokenUrl = `${getIssuer()}/api/mcp/oauth/token`

    let rotated: { access: string; refresh: string | null } | null = null

    await check('a refresh token exchanges for a fresh access token', async () => {
      // This is what keeps the connector working past the first hour without
      // the specialist signing in again. If it does not work, she has to
      // re-consent every hour and the daily workflow is not viable.
      const grant = await issueTokens({
        email: role.email,
        clientId: 'mcp_verification_script',
        scopes: ['content:read', 'content:write', 'offline_access'],
        resource: getResourceIdentifier(),
        withRefresh: true,
      })
      expect(Boolean(grant.refreshToken), 'offline_access should have produced a refresh token')

      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: grant.refreshToken!,
          client_id: 'mcp_verification_script',
        }),
      })
      const raw = await response.text()
      expect(response.ok, `expected 200, got ${response.status}: ${raw.slice(0, 300)}`)
      const body = JSON.parse(raw) as Record<string, string>
      expect(Boolean(body.access_token), 'no access_token returned')
      expect(body.token_type === 'Bearer', `unexpected token_type ${body.token_type}`)
      expect(Boolean(body.refresh_token), 'rotation should return a NEW refresh token')
      expect(body.refresh_token !== grant.refreshToken, 'the refresh token was not rotated')

      rotated = { access: body.access_token, refresh: body.refresh_token }
      // Keep the spent one so the replay case below can present it.
      ;(globalThis as Record<string, unknown>).__spentRefresh = grant.refreshToken
      return `rotated, expires_in=${body.expires_in}s`
    })

    await check('the renewed access token works on the MCP endpoint', async () => {
      expect(Boolean(rotated), 'no rotated token to test')
      const renewed = new McpClient(rotated!.access)
      const result = await renewed.call('search_content', { contentTypes: ['category'] })
      expect(result.ok, `the renewed token was refused: ${result.rawText}`)
      return 'search_content succeeded with the renewed token'
    })

    await check('replaying a spent refresh token is refused and revokes the family', async () => {
      const spent = (globalThis as Record<string, unknown>).__spentRefresh as string
      const response = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: spent,
          client_id: 'mcp_verification_script',
        }),
      })
      expect(response.status === 400, `expected 400, got ${response.status}`)
      const body = (await response.json()) as Record<string, string>
      expect(body.error === 'invalid_grant', `unexpected error ${body.error}`)
      expect(/revoked/i.test(body.error_description ?? ''), 'should say the family was revoked')

      // And the rotated access token from that family must now be dead.
      const dead = new McpClient(rotated!.access)
      let refused = false
      try {
        await dead.call('search_content', {})
      } catch (error) {
        refused = /401/.test(String(error))
      }
      expect(refused, 'the replay should have revoked the whole family, including the access token')
      return 'replay refused, family revoked, sibling access token dead'
    })

    // ── Writes ────────────────────────────────────────────────────────────
    section('Write workflow')

    if (!WRITE) {
      skip('the create / update / schedule workflow', 'pass --write to run it (creates a private draft)')
    } else {
      // The token-renewal section deliberately revoked the earlier family, so
      // the write cases need a fresh credential.
      const fresh = await issueTokens({
        email: role.email,
        clientId: 'mcp_verification_script',
        scopes: ['content:read', 'content:write'],
        resource: getResourceIdentifier(),
        withRefresh: false,
      })
      const w = new McpClient(fresh.accessToken)

      const sourceRef = `verification-${Date.now()}`
      const slug = `mcp-verification-${Date.now()}`

      await check('create_blog_draft creates a private draft', async () => {
        const result = await w.call('create_blog_draft', {
          slug,
          sourceRef,
          title: { he: 'בדיקת אימות', en: 'Verification Draft' },
          excerpt: { he: 'תקציר בדיקה', en: 'Verification excerpt' },
          content: { he: '<p>גוף הכתבה</p>', en: '<p>Body copy</p>' },
        })
        expect(result.ok, `create failed: ${result.rawText}`)
        expect(result.status === 'draft', `expected draft, got ${result.status}`)
        expect(result.created === true, 'should report created')
        createdId = result.contentId ?? null
        return `id ${createdId}`
      })

      await check('the draft is not publicly reachable', async () => {
        const response = await fetch(`${BASE}/he/news/${slug}`)
        expect(response.status === 404, `expected 404, got ${response.status}`)
        return 'HTTP 404 on the public URL'
      })

      await check('the draft is absent from the sitemap', async () => {
        const sitemap = await fetch(`${BASE}/sitemap.xml`).then((r) => r.text())
        expect(!sitemap.includes(slug), 'the draft slug appeared in the sitemap')
        return 'not in sitemap.xml'
      })

      await check('re-running the import with the same sourceRef does not duplicate', async () => {
        const result = await w.call('create_blog_draft', {
          slug: `${slug}-second`,
          sourceRef,
          title: { en: 'Should not create' },
        })
        expect(result.ok, `retry failed: ${result.rawText}`)
        expect(result.created === false, 'should report that nothing was created')
        expect(result.contentId === createdId, `returned a different id: ${result.contentId}`)
        return 'existing article returned'
      })

      await check('a forbidden field mixed with a legitimate one fails the WHOLE call', async () => {
        // The regression this guards: with a plain zod object on the tool's
        // input schema, `status` was stripped in transit, `seoTitle` was
        // applied, and the call returned ok:true. The publication gate held --
        // the article stayed a draft -- but a model that asked to publish got a
        // success back. Now the whole call is refused and names the field.
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const before = (current.data as { fields: Record<string, unknown> }).fields

        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          seoTitle: { en: 'Should not be applied' },
          status: 'published',
        })
        expect(!result.ok, 'the mixed payload should have been refused outright')
        expect(
          result.errorCode === 'FORBIDDEN_FIELD',
          `expected FORBIDDEN_FIELD, got ${result.errorCode}`
        )
        expect(/status/.test(result.rawText), `the message should name status: ${result.rawText}`)

        // And nothing landed -- not even the legitimate half.
        const after = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const afterFields = (after.data as { fields: Record<string, unknown> }).fields
        expect(
          JSON.stringify(afterFields.seoTitle) === JSON.stringify(before.seoTitle),
          'the legitimate field was applied despite the refusal'
        )
        expect(afterFields.status === 'draft', `status changed to ${afterFields.status}`)
        return 'refused atomically, neither field applied'
      })

      await check('a stale conflict token aborts the write', async () => {
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: '1999-01-01T00:00:00.000Z',
          seoTitle: { en: 'Should not land' },
        })
        expect(!result.ok, 'should have been rejected')
        expect(result.errorCode === 'CONFLICT', `expected CONFLICT, got ${result.errorCode}`)
        expect(Boolean(result.updatedAt), 'should return the current updatedAt to recover with')
        return `CONFLICT, current token returned`
      })

      await check('a correct conflict token lets the write through', async () => {
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          seoTitle: { he: 'כותרת SEO', en: 'SEO Title' },
          seoDescription: { he: 'תיאור SEO לבדיקה', en: 'SEO description for verification' },
        })
        expect(result.ok, `update failed: ${result.rawText}`)
        return 'updated'
      })

      await check('script tags in the body are stripped before storage', async () => {
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          content: { en: '<p>Safe</p><script>alert(1)</script>', he: '<p>בטוח</p>' },
        })
        expect(result.ok, `update failed: ${result.rawText}`)

        const after = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const fields = (after.data as { fields: Record<string, { en: string }> }).fields
        expect(!fields.content.en.includes('<script'), 'a script tag reached the database')
        expect(Boolean(result.warnings?.length), 'the strip should be reported')
        return 'stripped, and reported as a warning'
      })

      // ── The product collection association ──────────────────────────────

      await check('a new draft starts with no product collection', async () => {
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const fields = (current.data as { fields: Record<string, unknown> }).fields
        expect(
          'productCollection' in fields,
          'the field should always be present so a reader can tell it is readable'
        )
        expect(fields.productCollection === null, `expected null, got ${JSON.stringify(fields.productCollection)}`)
        return 'null, and reported as null rather than omitted'
      })

      await check('assigning a collection saves the whole ancestor chain', async () => {
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          productCollection: { collectionId },
        })
        expect(result.ok, `assign failed: ${result.rawText}`)

        const { adminDb } = await import('@/lib/firebase-admin')
        const stored = (await adminDb.collection('blogArticles').doc(createdId!).get()).data()
        const config = stored?.relatedProductsCarousel
        expect(config?.enabled === true, `enabled is ${config?.enabled}`)
        expect(
          Array.isArray(config?.categoryIds) && config.categoryIds.length === 3,
          `expected a 3-link chain, stored ${JSON.stringify(config?.categoryIds)}`
        )
        expect(
          config.categoryIds[2] === collectionId,
          'the chain does not end at the chosen collection'
        )
        expect(config?.mode === 'random', `mode is ${config?.mode}`)
        return `categoryIds ${JSON.stringify(config.categoryIds)}, maxProducts ${config.maxProducts}`
      })

      await check('reading it back returns the same selection, in both locales', async () => {
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const fields = (current.data as {
          fields: { productCollection: { collectionId: string; title: { he: string; en: string }; urls: { he: string; en: string } } | null }
        }).fields
        expect(fields.productCollection !== null, 'the selection read back as null')
        expect(
          fields.productCollection!.collectionId === collectionId,
          `read back ${fields.productCollection!.collectionId}`
        )
        expect(Boolean(fields.productCollection!.title.he), 'no Hebrew title')
        expect(Boolean(fields.productCollection!.title.en), 'no English title')
        return `${fields.productCollection!.title.he} / ${fields.productCollection!.title.en}`
      })

      await check('the storefront resolves products for that selection', async () => {
        // The point of the whole feature: the stored chain is one the product
        // query actually matches. Checked through the same module the article
        // page renders with, so this fails if the chain is subtly wrong rather
        // than merely well-formed.
        const { adminDb } = await import('@/lib/firebase-admin')
        const stored = (await adminDb.collection('blogArticles').doc(createdId!).get()).data()
        const { fetchRelatedProductsForArticle } = await import('@/lib/blog-related-products')
        const products = await fetchRelatedProductsForArticle(stored?.relatedProductsCarousel)
        expect(products.length > 0, 'the saved selection resolves to no products')
        expect(
          products.length <= stored!.relatedProductsCarousel.maxProducts,
          `returned ${products.length}, over the ${stored!.relatedProductsCarousel.maxProducts} cap`
        )
        return `${products.length} product cards would render`
      })

      await check('an unrelated edit leaves the selection alone', async () => {
        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          seoDescription: { he: 'תיאור חדש', en: 'A different description' },
        })
        expect(result.ok, `update failed: ${result.rawText}`)

        const after = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const fields = (after.data as { fields: { productCollection: { collectionId: string } | null } }).fields
        expect(fields.productCollection !== null, 'an unrelated edit cleared the selection')
        expect(fields.productCollection!.collectionId === collectionId, 'the selection changed')
        return 'selection preserved through a partial update'
      })

      await check('maxProducts survives an edit that only names the collection', async () => {
        // Partial-update behaviour inside the stored object: the whole field is
        // rewritten on every write, so a re-assignment that says nothing about
        // the count must not reset it.
        let current = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const withCount = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          productCollection: { collectionId, maxProducts: 4 },
        })
        expect(withCount.ok, `set failed: ${withCount.rawText}`)

        current = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const reassign = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          productCollection: { collectionId },
        })
        expect(reassign.ok, `reassign failed: ${reassign.rawText}`)

        const { adminDb } = await import('@/lib/firebase-admin')
        const stored = (await adminDb.collection('blogArticles').doc(createdId!).get()).data()
        expect(
          stored?.relatedProductsCarousel?.maxProducts === 4,
          `maxProducts reset to ${stored?.relatedProductsCarousel?.maxProducts}`
        )
        return 'maxProducts 4 preserved'
      })

      await check('an unknown collection id is NOT_FOUND and changes nothing', async () => {
        const current = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          productCollection: { collectionId: 'definitely-not-a-collection' },
        })
        expect(!result.ok, 'an invented id was accepted')
        expect(result.errorCode === 'NOT_FOUND', `expected NOT_FOUND, got ${result.errorCode}`)

        const after = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const fields = (after.data as { fields: { productCollection: { collectionId: string } | null } }).fields
        expect(fields.productCollection?.collectionId === collectionId, 'the refusal still wrote something')
        return 'refused, previous selection intact'
      })

      await check('the raw carousel object cannot be written', async () => {
        const current = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          relatedProductsCarousel: { enabled: true, mode: 'random', categoryIds: ['x'], maxProducts: 99 },
        })
        expect(!result.ok, 'the raw field was accepted')
        expect(result.errorCode === 'FORBIDDEN_FIELD', `expected FORBIDDEN_FIELD, got ${result.errorCode}`)
        return 'refused by name'
      })

      await check('categoryIds cannot be smuggled in through productCollection', async () => {
        const current = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          productCollection: { collectionId, categoryIds: ['anything'] },
        })
        expect(!result.ok, 'a hand-built chain was accepted')
        expect(result.errorCode === 'FORBIDDEN_FIELD', `expected FORBIDDEN_FIELD, got ${result.errorCode}`)
        return 'the chain stays server-derived'
      })

      await check('a stale token aborts a collection change too', async () => {
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: '1999-01-01T00:00:00.000Z',
          productCollection: null,
        })
        expect(!result.ok, 'should have been rejected')
        expect(result.errorCode === 'CONFLICT', `expected CONFLICT, got ${result.errorCode}`)

        const after = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const fields = (after.data as { fields: { productCollection: unknown } }).fields
        expect(fields.productCollection !== null, 'the stale write cleared the selection anyway')
        return 'CONFLICT, selection untouched'
      })

      await check('null clears the selection and the section stops rendering', async () => {
        const current = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const result = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          productCollection: null,
        })
        expect(result.ok, `clear failed: ${result.rawText}`)

        const after = await w.call('get_content', { contentType: 'blog_article', contentId: createdId })
        const fields = (after.data as { fields: { productCollection: unknown } }).fields
        expect(fields.productCollection === null, `expected null, got ${JSON.stringify(fields.productCollection)}`)

        const { adminDb } = await import('@/lib/firebase-admin')
        const stored = (await adminDb.collection('blogArticles').doc(createdId!).get()).data()
        const { fetchRelatedProductsForArticle } = await import('@/lib/blog-related-products')
        const products = await fetchRelatedProductsForArticle(stored?.relatedProductsCarousel)
        expect(products.length === 0, `${products.length} products still resolve after clearing`)
        return 'cleared, and no products resolve'
      })

      await check('the collection write touched nothing but the article', async () => {
        // The permission boundary, asserted against the database rather than
        // inferred from the tool schema.
        const { adminDb } = await import('@/lib/firebase-admin')
        const category = (await adminDb.collection('categories').doc(collectionId!).get()).data()
        expect(category?.seoUpdatedVia === undefined, 'the category document was written')
        expect(category?.isEnabled === true, 'the category visibility changed')
        return 'the category document is untouched'
      })

      // ── Image dimensions ────────────────────────────────────────────────

      await check('an undersized editorial image is refused with its measurements', async () => {
        const result = await w.call('upload_article_image', {
          altHe: 'תמונה קטנה מדי',
          altEn: 'Too small',
          imageBase64: (await makePng(600, 314)).toString('base64'),
          mimeType: 'image/png',
        })
        expect(!result.ok, 'an undersized image was stored')
        expect(/600x314/.test(result.rawText), `the message should measure it: ${result.rawText}`)
        expect(/1200x628/.test(result.rawText), 'the message should state the target')
        return 'refused, no upscaling'
      })

      await check('a wrong-shape editorial image is refused until a crop is asked for', async () => {
        const base = {
          altHe: 'יחס לא נכון',
          altEn: 'Wrong ratio',
          imageBase64: (await makePng(1920, 1080)).toString('base64'),
          mimeType: 'image/png',
        }
        const strict = await w.call('upload_article_image', base)
        expect(!strict.ok, 'a 16:9 source was cropped without being asked')
        expect(/fit/.test(strict.rawText), `the message should name the escape hatch: ${strict.rawText}`)

        const cropped = await w.call('upload_article_image', { ...base, fit: 'cover' })
        expect(cropped.ok, `the explicit crop failed: ${cropped.rawText}`)
        if (cropped.contentId) uploadedPaths.add(cropped.contentId)
        const data = cropped.data as { width: number; height: number }
        expect(data.width === 1200 && data.height === 628, `stored ${data.width}x${data.height}`)
        return `refused, then 1920x1080 -> ${data.width}x${data.height} on request`
      })

      await check('an oversized editorial image is stored at exactly 1200x628', async () => {
        const result = await w.call('upload_article_image', {
          altHe: 'תמונה גדולה',
          altEn: 'Oversized but correctly proportioned',
          imageBase64: (await makePng(1650, 863)).toString('base64'),
          mimeType: 'image/png',
        })
        expect(result.ok, `upload failed: ${result.rawText}`)
        if (result.contentId) uploadedPaths.add(result.contentId)
        const data = result.data as { width: number; height: number; sourceDimensions?: string }
        expect(data.width === 1200 && data.height === 628, `stored ${data.width}x${data.height}`)
        expect(data.sourceDimensions === '1650x863', `source not reported: ${data.sourceDimensions}`)

        // Measured off the stored object, not taken from the response.
        const stored = Buffer.from(await (await fetch(result.url!)).arrayBuffer())
        const sharpLib = (await import('sharp')).default
        const meta = await sharpLib(stored).metadata()
        expect(
          meta.width === 1200 && meta.height === 628,
          `the stored file is ${meta.width}x${meta.height}`
        )
        return `1650x863 -> ${meta.width}x${meta.height} ${meta.format}`
      })

      await check('a body image keeps its own proportions', async () => {
        const result = await w.call('upload_article_image', {
          altHe: 'תמונה בגוף הכתבה',
          altEn: 'In-body image',
          purpose: 'inline',
          imageBase64: (await makePng(900, 900)).toString('base64'),
          mimeType: 'image/png',
        })
        expect(result.ok, `inline upload failed: ${result.rawText}`)
        if (result.contentId) uploadedPaths.add(result.contentId)
        const data = result.data as { width: number; height: number }
        expect(data.width === 900 && data.height === 900, `stored ${data.width}x${data.height}`)
        return 'a square body image stays square'
      })

      await check('an incomplete article is refused by schedule_blog_post', async () => {
        // It has no featured image at this point.
        const result = await w.call('schedule_blog_post', {
          id: createdId,
          publishAt: '2027-01-15T09:00',
        })
        expect(!result.ok, 'should have been refused')
        expect(/featuredImage/.test(result.rawText), `unexpected message: ${result.rawText}`)
        return 'missing requirements listed'
      })

      await check('schedule_blog_post stores UTC for a Jerusalem wall-clock time', async () => {
        // A real 1200x628, not the 1x1 placeholder this used to send: the
        // featured image is now measured, and a 1x1 is refused for the same
        // reason any undersized source is.
        const image = await w.call('upload_article_image', {
          altHe: 'תמונת בדיקה',
          altEn: 'Verification image',
          imageBase64: (await makePng(1200, 628)).toString('base64'),
          mimeType: 'image/png',
        })
        expect(image.ok, `upload failed: ${image.rawText}`)
        if (image.contentId) uploadedPaths.add(image.contentId)

        const current = await w.call('get_content', {
          contentType: 'blog_article',
          contentId: createdId,
        })
        const completed = await w.call('update_blog_content', {
          id: createdId,
          expectedUpdatedAt: current.updatedAt,
          featuredImage: image.url,
          featuredImageAlt: { he: 'תמונת בדיקה', en: 'Verification image' },
        })
        expect(completed.ok, `completion failed: ${completed.rawText}`)

        const result = await w.call('schedule_blog_post', {
          id: createdId,
          publishAt: '2027-01-15T09:00',
          expectedUpdatedAt: completed.updatedAt,
        })
        expect(result.ok, `schedule failed: ${result.rawText}`)
        expect(result.status === 'scheduled', `expected scheduled, got ${result.status}`)
        // 09:00 Jerusalem in January is UTC+2.
        expect(
          result.publishAt === '2027-01-15T07:00:00.000Z',
          `expected 07:00Z, got ${result.publishAt}`
        )
        return `09:00 Asia/Jerusalem → ${result.publishAt}`
      })

      await check('a scheduled article is still not public and not in the sitemap', async () => {
        const page = await fetch(`${BASE}/he/news/${slug}`)
        expect(page.status === 404, `expected 404, got ${page.status}`)
        const sitemap = await fetch(`${BASE}/sitemap.xml`).then((r) => r.text())
        expect(!sitemap.includes(slug), 'a scheduled slug appeared in the sitemap')
        return 'private until its time'
      })

      await check('unschedule_blog_post returns it to a draft', async () => {
        const result = await w.call('unschedule_blog_post', { id: createdId })
        expect(result.ok, `unschedule failed: ${result.rawText}`)
        expect(result.status === 'draft', `expected draft, got ${result.status}`)
        return 'back to draft'
      })

      // ── Category SEO, at all three levels ───────────────────────────────
      //
      // Driven through the real protocol against real categories, because the
      // things that broke here cannot be seen from a unit test: a Hebrew-only
      // write erasing the English value is a property of how Firestore replaces
      // a map, and whether the storefront picks the new copy up is a property
      // of the page.
      section('Category SEO (category / subcategory / sub-subcategory)')

      const { adminDb: db } = await import('@/lib/firebase-admin')
      const CATEGORY_SEO_FIELDS = [
        'pageHeading',
        'seoTitle',
        'seoDescription',
        'contentTitle',
        'seoContent',
        'description',
        'image',
      ] as const

      /** Snapshot every field the cases can touch, once per category. */
      async function snapshot(id: string): Promise<void> {
        if (categorySnapshots.has(id)) return
        const data = (await db.collection('categories').doc(id).get()).data() ?? {}
        const kept: Record<string, unknown> = {}
        for (const field of [...CATEGORY_SEO_FIELDS, 'updatedAt', 'seoUpdatedBy', 'seoUpdatedVia']) {
          kept[field] = data[field]
        }
        categorySnapshots.set(id, kept)
      }

      async function storedCategory(id: string): Promise<Record<string, unknown>> {
        return (await db.collection('categories').doc(id).get()).data() ?? {}
      }

      /** The three levels of one branch, found the way a caller would find them. */
      const levels: Array<{ level: number; path: string; id: string }> = []

      await check('search_content finds a category at each of the three levels', async () => {
        for (const [level, path] of [
          [0, 'women'],
          [1, 'women/shoes'],
          [2, 'women/shoes/boots'],
        ] as const) {
          const result = await w.call('search_content', {
            contentTypes: ['category'],
            query: path,
            level,
          })
          expect(result.ok, `search failed: ${result.rawText}`)
          const hits = (result.data as {
            results: Array<{
              contentId: string
              category: {
                level: number
                levelName: string
                path: string
                parentId: string | null
                parentPath: string | null
                breadcrumb: { he: string; en: string }
                urls: { he: string; en: string }
              }
            }>
          }).results
          const hit = hits.find((entry) => entry.category?.path === path)
          expect(Boolean(hit), `${path} not found at level ${level}`)
          expect(hit!.category.level === level, `${path} reported level ${hit!.category.level}`)
          expect(Boolean(hit!.category.breadcrumb.he), `${path} has no Hebrew breadcrumb`)
          expect(
            hit!.category.urls.he.includes(`/he/collection/${path}`),
            `bad he URL: ${hit!.category.urls.he}`
          )
          expect(
            level === 0 ? hit!.category.parentId === null : Boolean(hit!.category.parentId),
            `${path} parent is ${hit!.category.parentId}`
          )
          if (level > 0) {
            expect(
              path.startsWith(`${hit!.category.parentPath}/`),
              `${path} parentPath is ${hit!.category.parentPath}`
            )
          }
          levels.push({ level, path, id: hit!.contentId })
        }
        return levels.map((entry) => `L${entry.level} ${entry.path}`).join(', ')
      })

      await check('a Hebrew name and a pasted collection URL find the same category', async () => {
        const target = levels.find((entry) => entry.level === 2)!
        for (const query of ['מגפיים', `${BASE}/he/collection/${target.path}`]) {
          const result = await w.call('search_content', { contentTypes: ['category'], query })
          expect(result.ok, `search failed for ${query}: ${result.rawText}`)
          const hits = (result.data as { results: Array<{ contentId: string }> }).results
          expect(
            hits.some((hit) => hit.contentId === target.id),
            `"${query}" missed ${target.path}`
          )
        }
        return 'Hebrew name and pasted URL both resolve'
      })

      await check('search distinguishes two categories that share a name', async () => {
        // Each outlet page is named after its full-price twin, so a name alone
        // is ambiguous. The breadcrumbs must not be.
        const result = await w.call('search_content', { contentTypes: ['category'], query: 'מגפיים' })
        const hits = (result.data as {
          results: Array<{ title: string; category: { path: string; breadcrumb: { he: string } } }>
        }).results
        const sameName = hits.filter((hit) => hit.title === 'מגפיים')
        if (sameName.length < 2) return 'only one category named מגפיים in this data'
        const breadcrumbs = new Set(sameName.map((hit) => hit.category.breadcrumb.he))
        expect(
          breadcrumbs.size === sameName.length,
          `${sameName.length} categories share a name and ${breadcrumbs.size} breadcrumbs`
        )
        return `${sameName.length} same-named categories, all distinguishable`
      })

      await check('get_content returns the complete editable SEO surface', async () => {
        for (const target of levels) {
          const result = await w.call('get_content', {
            contentType: 'category',
            contentId: target.id,
          })
          expect(result.ok, `read failed for ${target.path}: ${result.rawText}`)
          const data = result.data as {
            editableFields: Array<{ field: string; current: unknown; fallbackWhenEmpty: string }>
            writeSemantics: Record<string, unknown>
            category: { level: number; path: string }
          }
          const names = data.editableFields.map((entry) => entry.field).sort()
          expect(
            JSON.stringify(names) === JSON.stringify([...CATEGORY_SEO_FIELDS].sort()),
            `${target.path} exposed ${JSON.stringify(names)}`
          )
          // Present whether or not it is filled: an absent key reads as "this
          // integration cannot see that field".
          for (const entry of data.editableFields) {
            expect('current' in entry, `${entry.field} has no current value`)
            expect(Boolean(entry.fallbackWhenEmpty), `${entry.field} has no fallback stated`)
          }
          expect(Boolean(data.writeSemantics), 'the clearing contract was not returned')
          expect(data.category.level === target.level, `${target.path} level mismatch`)
          expect(Boolean(result.updatedAt), 'no conflict token was returned')
        }
        return `7 editable fields at all ${levels.length} levels`
      })

      for (const target of levels) {
        const label = `L${target.level} ${target.path}`

        await check(`${label}: both languages can be written together`, async () => {
          await snapshot(target.id)
          const before = await w.call('get_content', {
            contentType: 'category',
            contentId: target.id,
          })
          const result = await w.call('update_category_seo', {
            id: target.id,
            expectedUpdatedAt: before.updatedAt,
            seoTitle: { he: `בדיקה עברית ${target.level}`, en: `Verify EN ${target.level}` },
            seoDescription: { he: `תיאור עברית ${target.level}`, en: `Description EN ${target.level}` },
          })
          expect(result.ok, `write failed: ${result.rawText}`)
          const saved = (result.data as { saved: Record<string, { he: string; en: string }> }).saved
          expect(saved.seoTitle.he === `בדיקה עברית ${target.level}`, 'he not saved')
          expect(saved.seoTitle.en === `Verify EN ${target.level}`, 'en not saved')
          expect(Boolean(result.updatedAt), 'no new updatedAt was returned')
          return 'seoTitle and seoDescription set in both languages'
        })

        await check(`${label}: a Hebrew-only update leaves English untouched`, async () => {
          const result = await w.call('update_category_seo', {
            id: target.id,
            seoTitle: { he: `עברית בלבד ${target.level}` },
          })
          expect(result.ok, `write failed: ${result.rawText}`)

          const stored = await storedCategory(target.id)
          const title = stored.seoTitle as { he: string; en: string }
          expect(title.he === `עברית בלבד ${target.level}`, `he is ${title.he}`)
          expect(
            title.en === `Verify EN ${target.level}`,
            `THE ENGLISH VALUE WAS LOST: ${JSON.stringify(title.en)}`
          )
          // And the field the call did not mention is untouched.
          const description = stored.seoDescription as { he: string; en: string }
          expect(description.en === `Description EN ${target.level}`, 'an unrelated field changed')
          return 'Hebrew rewritten, English and seoDescription intact'
        })

        await check(`${label}: an English-only update leaves Hebrew untouched`, async () => {
          const result = await w.call('update_category_seo', {
            id: target.id,
            seoTitle: { en: `English only ${target.level}` },
          })
          expect(result.ok, `write failed: ${result.rawText}`)
          const title = (await storedCategory(target.id)).seoTitle as { he: string; en: string }
          expect(title.en === `English only ${target.level}`, `en is ${title.en}`)
          expect(
            title.he === `עברית בלבד ${target.level}`,
            `THE HEBREW VALUE WAS LOST: ${JSON.stringify(title.he)}`
          )
          return 'English rewritten, Hebrew intact'
        })

        await check(`${label}: one language can be cleared on its own`, async () => {
          const result = await w.call('update_category_seo', {
            id: target.id,
            seoTitle: { en: '' },
          })
          expect(result.ok, `clear failed: ${result.rawText}`)
          const title = (await storedCategory(target.id)).seoTitle as { he: string; en: string }
          expect(title.en === '', `en is ${JSON.stringify(title.en)}`)
          expect(title.he === `עברית בלבד ${target.level}`, 'Hebrew was lost by clearing English')
          return 'English cleared, Hebrew kept'
        })

        await check(`${label}: null removes the field in both languages`, async () => {
          const result = await w.call('update_category_seo', {
            id: target.id,
            seoTitle: null,
          })
          expect(result.ok, `clear failed: ${result.rawText}`)
          const cleared = (result.data as { clearedFields: string[] }).clearedFields
          expect(cleared.includes('seoTitle'), `clearedFields is ${JSON.stringify(cleared)}`)

          const stored = await storedCategory(target.id)
          expect(
            stored.seoTitle === undefined,
            `the field is still there: ${JSON.stringify(stored.seoTitle)}`
          )
          // The admin form clears by deleting the field too, so the two writers
          // leave the same document behind.
          expect(stored.seoDescription !== undefined, 'an unrelated field was removed as well')
          return 'seoTitle deleted, seoDescription kept'
        })

        await check(`${label}: a stale conflict token aborts the write`, async () => {
          const before = await storedCategory(target.id)
          const result = await w.call('update_category_seo', {
            id: target.id,
            expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
            seoDescription: { he: 'לא אמור להיכתב' },
          })
          expect(!result.ok, 'a stale token was accepted')
          expect(result.errorCode === 'CONFLICT', `expected CONFLICT, got ${result.errorCode}`)
          const after = await storedCategory(target.id)
          expect(
            JSON.stringify(after.seoDescription) === JSON.stringify(before.seoDescription),
            'the refused write still changed the document'
          )
          return 'CONFLICT, nothing written'
        })
      }

      await check('the H1 override reaches the rendered page, and clearing it restores the composed heading', async () => {
        // The end of the chain: Firestore -> resolveCollectionHeading ->
        // server-rendered <h1>. The collection route renders per request, so
        // this reads the live page rather than waiting on a cache.
        const target = levels.find((entry) => entry.level === 2)!
        await snapshot(target.id)

        const probe = `כותרת אימות ${Date.now()}`
        const set = await w.call('update_category_seo', {
          id: target.id,
          pageHeading: { he: probe },
        })
        expect(set.ok, `write failed: ${set.rawText}`)

        const page = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        expect(
          new RegExp(`<h1[^>]*>[^<]*${probe}`).test(page),
          'the H1 override is not inside the rendered <h1>'
        )

        const cleared = await w.call('update_category_seo', { id: target.id, pageHeading: null })
        expect(cleared.ok, `clear failed: ${cleared.rawText}`)
        const after = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        expect(!after.includes(probe), 'the cleared override is still rendered')
        expect(
          /<h1[^>]*>[^<]*מגפיים/.test(after),
          'the composed Hebrew heading did not come back'
        )
        return 'H1 set, rendered, cleared, composed heading restored'
      })

      await check('seoTitle reaches the <title>, and clearing it restores the composed title', async () => {
        const target = levels.find((entry) => entry.level === 2)!
        await snapshot(target.id)

        const probe = `אימות כותרת מטא ${Date.now()}`
        const set = await w.call('update_category_seo', {
          id: target.id,
          seoTitle: { he: probe },
        })
        expect(set.ok, `write failed: ${set.rawText}`)
        const page = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        expect(page.includes(`<title>${probe}`), 'the meta title is not in the rendered <title>')

        const cleared = await w.call('update_category_seo', { id: target.id, seoTitle: null })
        expect(cleared.ok, `clear failed: ${cleared.rawText}`)
        const after = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        expect(!after.includes(probe), 'the cleared meta title is still rendered')
        expect(/<title>[^<]*SAKO-OR/.test(after), 'no composed title came back')
        return '<title> set, cleared, composed title restored'
      })

      await check('the editorial block appears and disappears with seoContent', async () => {
        const target = levels.find((entry) => entry.level === 1)!
        await snapshot(target.id)

        const heading = `מדריך אימות ${Date.now()}`
        const body = `פסקת אימות ${Date.now()}`
        const set = await w.call('update_category_seo', {
          id: target.id,
          contentTitle: { he: heading },
          seoContent: { he: `<p>${body}</p><script>alert(1)</script>` },
        })
        expect(set.ok, `write failed: ${set.rawText}`)
        expect(
          (set.warnings ?? []).some((warning) => /markup/i.test(warning)),
          `a stripped script tag should be reported: ${JSON.stringify(set.warnings)}`
        )

        const stored = await storedCategory(target.id)
        const content = stored.seoContent as { he: string }
        expect(!content.he.includes('<script'), 'a script tag was stored')

        const page = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        expect(page.includes(body), 'the editorial body is not on the page')
        expect(page.includes(heading), 'the editorial heading is not on the page')

        // Clearing the body removes the section, heading included -- the block is
        // gated on seoContent alone, and contentTitle is still stored.
        const cleared = await w.call('update_category_seo', { id: target.id, seoContent: null })
        expect(cleared.ok, `clear failed: ${cleared.rawText}`)
        expect(
          ((await storedCategory(target.id)).contentTitle as { he?: string })?.he?.includes(heading),
          'contentTitle should still be stored — only seoContent was cleared'
        )
        const after = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        expect(!after.includes(body), 'the cleared editorial body is still rendered')
        expect(!after.includes(heading), 'the heading of a removed section is still rendered')
        return 'section rendered, then removed with its heading'
      })

      await check('the English page is unaffected by a Hebrew-only editorial block', async () => {
        const target = levels.find((entry) => entry.level === 1)!
        const body = `פסקה עברית בלבד ${Date.now()}`
        const set = await w.call('update_category_seo', {
          id: target.id,
          seoContent: { he: `<p>${body}</p>` },
        })
        expect(set.ok, `write failed: ${set.rawText}`)

        const he = await fetchRendered(`${BASE}/he/collection/${target.path}`)
        const en = await fetchRendered(`${BASE}/en/collection/${target.path}`)
        expect(he.includes(body), 'the Hebrew page is missing its own copy')
        expect(!en.includes(body), 'the English page rendered the Hebrew copy')
        return 'Hebrew copy on /he only — no cross-language fallback'
      })

      await check('a successful write reports the two collection URLs it flushed', async () => {
        const target = levels.find((entry) => entry.level === 2)!
        const result = await w.call('update_category_seo', {
          id: target.id,
          description: { he: 'תיאור אימות' },
        })
        expect(result.ok, `write failed: ${result.rawText}`)
        const revalidated = (result.data as { revalidated: string[] }).revalidated
        expect(
          revalidated.includes(`/he/collection/${target.path}`) &&
            revalidated.includes(`/en/collection/${target.path}`),
          `revalidated ${JSON.stringify(revalidated)}`
        )
        return revalidated.join(', ')
      })

      await check('a category image must come from upload_article_image, and can be cleared', async () => {
        const target = levels.find((entry) => entry.level === 2)!
        await snapshot(target.id)

        const refused = await w.call('update_category_seo', {
          id: target.id,
          image: 'https://evil.test/a.jpg',
        })
        expect(!refused.ok, 'an external image host was accepted')

        const upload = await w.call('upload_article_image', {
          altHe: 'תמונת קטגוריה',
          altEn: 'Category image',
          imageBase64: (await makePng(1200, 628)).toString('base64'),
          mimeType: 'image/png',
        })
        expect(upload.ok, `upload failed: ${upload.rawText}`)
        if (upload.contentId) uploadedPaths.add(upload.contentId)

        const set = await w.call('update_category_seo', { id: target.id, image: upload.url })
        expect(set.ok, `write failed: ${set.rawText}`)
        expect((await storedCategory(target.id)).image === upload.url, 'the image was not stored')

        const cleared = await w.call('update_category_seo', { id: target.id, image: null })
        expect(cleared.ok, `clear failed: ${cleared.rawText}`)
        expect((await storedCategory(target.id)).image === undefined, 'the image was not removed')
        return 'external host refused, uploaded image set, then removed'
      })

      await check('no category write touched structure, visibility or ordering', async () => {
        // The permission boundary, asserted against the documents rather than
        // inferred from the schema -- after a few dozen writes have landed on
        // all three of them.
        for (const target of levels) {
          const stored = await storedCategory(target.id)
          const original = categorySnapshots.get(target.id)
          if (!original) continue
          expect(stored.path === target.path, `${target.path}: path changed to ${stored.path}`)
          expect(stored.level === target.level, `${target.path}: level changed`)
          expect(stored.isEnabled === true, `${target.path}: visibility changed`)
          expect(typeof stored.sortOrder === 'number', `${target.path}: sortOrder was removed`)
          expect(Boolean(stored.name), `${target.path}: the name was removed`)
          expect(stored.seoUpdatedVia === 'mcp', `${target.path}: provenance was not stamped`)
        }
        return 'path, level, name, visibility and ordering all unchanged'
      })
    }
  } finally {
    section('Cleanup')

    if (categorySnapshots.size > 0) {
      // Restored field by field rather than by overwriting the document: a
      // category carries structure, merchandising references and ordering this
      // script never read, and a whole-document `set` would be the one way this
      // verification could do real damage. A field that was absent is deleted
      // again; `updatedAt` goes back to the stored instant so the sitemap's
      // lastModified is restored too.
      try {
        const { adminDb } = await import('@/lib/firebase-admin')
        const { FieldValue } = await import('firebase-admin/firestore')
        for (const [id, fields] of categorySnapshots) {
          const payload: Record<string, unknown> = {}
          for (const [field, value] of Object.entries(fields)) {
            payload[field] = value === undefined ? FieldValue.delete() : value
          }
          await adminDb.collection('categories').doc(id).update(payload)
        }
        console.log(
          `  Restored ${categorySnapshots.size} category document(s) to their original SEO values.`
        )
      } catch (error) {
        console.error(
          '  COULD NOT RESTORE THE CATEGORY DOCUMENTS. Their SEO fields still hold verification ' +
            'text — fix them in /admin/categories.',
          error
        )
      }
    }

    if (uploadedPaths.size > 0) {
      // The image cases upload real files now, not a 1x1 placeholder, and the
      // store is content-addressed -- so without this the bucket accumulates a
      // few hundred KB of noise every time anyone runs the script.
      try {
        const { adminStorage } = await import('@/lib/firebase-admin')
        const bucket = adminStorage.bucket(
          process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
            `${process.env.FIREBASE_PROJECT_ID ?? 'sako-or'}.firebasestorage.app`
        )
        for (const path of uploadedPaths) await bucket.file(path).delete({ ignoreNotFound: true })
        console.log(`  Deleted ${uploadedPaths.size} verification image(s) from storage.`)
      } catch (error) {
        console.error('  Could NOT delete the verification images.', error)
      }
    }

    if (createdId) {
      try {
        const { adminDb } = await import('@/lib/firebase-admin')
        const revisions = await adminDb
          .collection('blogArticles')
          .doc(createdId)
          .collection('revisions')
          .get()
        for (const doc of revisions.docs) await doc.ref.delete()
        await adminDb.collection('blogArticles').doc(createdId).delete()
        console.log(`  Deleted the verification draft ${createdId} and its revisions.`)
      } catch (error) {
        console.error(
          `  Could NOT delete the verification draft ${createdId}. Remove it by hand in /admin/blog.`,
          error
        )
      }
    } else {
      console.log('  Nothing was created, so nothing to clean up.')
    }

    try {
      const { revokeAllForEmail: revoke } = await import('@/lib/mcp/oauth/store')
      await revoke(role.email)
      console.log('  Revoked the verification tokens.')
    } catch (error) {
      console.error('  Could not revoke the verification tokens; they expire in an hour.', error)
    }
  }

  console.log(`\n${'='.repeat(60)}`)
  console.log(`passed: ${passed}   failed: ${failed}   skipped: ${skipped}`)
  if (!WRITE) {
    console.log('Run again with --write to exercise the create / update / schedule workflow.')
  }
  process.exit(failed > 0 ? 1 : 0)
}

void main()
