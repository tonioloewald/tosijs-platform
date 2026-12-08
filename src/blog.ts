import {
  tosi,
  Component,
  elements,
  vars,
  varDefault,
  bindings,
  getListItem,
  tosiValue,
  PartsMap,
} from 'tosijs'
import {
  currentPostPath,
  isPublished,
  POST_COLLECTION,
  UNPUBLISHED_DATE,
} from '../functions/shared/post'
import {
  copiedLinkMessage,
  formatBlogDate,
  resolvePostPath,
  shareableLink,
  computeProofNotes,
  inferResolutions,
  nextWatermark,
  watermarkOfListing,
  type ProofNote,
} from './blog-pure'
import {
  markdownViewer,
  sideNav,
  SideNav,
  postNotification,
  tabSelector,
  icons,
  popMenu,
  MarkdownViewer,
  TabSelector,
  makeSorter,
  tosiSegmented,
} from 'tosijs-ui'
// Since tosijs-ui 1.14 the editor and live examples are subpath exports, so
// the root bundle no longer drags CodeMirror in.
import { codeEditor, CodeEditor } from 'tosijs-ui/code-editor'
import { LiveExample } from 'tosijs-ui/live-example'

import * as tosijs from 'tosijs'
import * as tosijsui from 'tosijs-ui'
import { service, ServiceRequestType } from './firebase'
import { getPrefetchedDoc } from './prefetched'
import { app } from './app'
import { randomID } from './random-id'
import { assetManager } from './asset-manager'

/** How many posts the full index download asks for. */
const FULL_INDEX = 2000
/** localStorage key of the drafts refresh watermark, kept beside `blog-index-cache`. */
const EDITED_THROUGH = 'blog-index-edited-through'
/** The index holds every post as it was at this time (blog-pure nextWatermark), or nothing is promised. */
let editedThrough: string | undefined
const saveEditedThrough = () => {
  if (editedThrough) localStorage.setItem(EDITED_THROUGH, editedThrough)
  else localStorage.removeItem(EDITED_THROUGH)
}

export interface BlogRef {
  _path?: string
  title: string
  // `string`, not `''`. This was declared as the LITERAL empty string, so
  // TypeScript believed a ref's path could only ever be `''` — which made every
  // real slug a type error waiting to be `as`-cast away, and quietly justified
  // the `as unknown as BlogRef` casts dotted around this file.
  path: string
  date?: string
  keywords?: string[]
  summary: string
  /** Server-stamped on every save: drafts sort by it (they have no date). */
  _modified?: string
}

const recentFirst = makeSorter(
  (ref: { date?: any }) => [ref.date || ''],
  [false]
)
const recentlyEditedFirst = makeSorter(
  (ref: { _modified?: string }) => [ref._modified || ''],
  [false]
)

/** The fields the post index carries. */
const INDEX_FIELDS = 'title,date,summary,keywords,path,_modified'

// Turndown for HTML→Markdown conversion (bundled, not CDN)
import TurndownService from 'turndown'

let turndownService: TurndownService | null = null

function getTurndownService(): TurndownService {
  if (turndownService) return turndownService

  turndownService = new TurndownService({ headingStyle: 'atx' })
  turndownService.addRule('keep', {
    filter: ['img'],
    replacement(_content: string, node: Node) {
      return (node as Element).outerHTML
    },
  })
  return turndownService
}

function htmlToMarkdown(html: string): string {
  const service = getTurndownService()
  return service.turndown(html)
}

export interface BlogPost extends BlogRef {
  content: string
  format?: 'markdown' | 'html'
  author: string
}

const emptyPost: BlogPost = {
  title: '',
  path: '',
  content: '',
  format: 'markdown',
  date: '',
  keywords: [],
  summary: '',
  author: '',
}

export interface Asset {
  name: string
  id: string
}

const toggleAssetManagerItem = () => {
  const assets = document.querySelector('asset-manager')
  const caption = assets ? 'Hide Asset Manager' : 'Asset Manager'
  const action = () => {
    if (assets) assets.remove()
    else document.body.append(assetManager())
  }
  return {
    icon: 'image',
    caption,
    action,
  }
}

function featuredImage(content: string): string[] {
  return (
    content.match(/!\[[^\]]+\]\((.*?)\)/) ||
    content.match(/<img[^>]+src="(.*?)"/) ||
    []
  )
}

export const { blog } = tosi({
  blog: {
    title: 'inconsequence',
    index: [] as BlogRef[],
    indexVisible: 'published',
    filterText: '',
    filtered: [] as BlogRef[],
    visiblePosts: 6,
    currentPost: { ...emptyPost },
    editorPost: { ...emptyPost },
    otherPosts: [] as BlogPost[],
    filterIndex(filterText?: string) {
      if (filterText !== undefined) {
        blog.filterText.value = filterText
      }
      const published = blog.indexVisible.valueOf() === 'published'
      const visible = published
        ? (ref: { date?: any }) => isPublished(ref)
        : (ref: { date?: any }) => !isPublished(ref)
      // Drafts have no date: most recently edited first.
      const order = published ? recentFirst : recentlyEditedFirst
      if (blog.filterText) {
        const needle = blog.filterText.toLocaleLowerCase()
        blog.filtered.value = blog.index.value
          .filter(visible)
          .filter(
            (ref) =>
              ref.title.toLocaleLowerCase().includes(needle) ||
              (ref.keywords &&
                ref.keywords.find((word) => word.includes(needle)))
          )
          .sort(order)
      } else {
        blog.filtered.value = blog.index.value.filter(visible).sort(order)
      }
    },
    /**
     * Merge the most recently edited posts into the index, so drafts edited
     * elsewhere (or since the index was cached) show up when switching to drafts.
     */
    async refreshRecentlyEdited(count = 30) {
      // Only what was edited after the watermark, when there is one (#4050):
      // see nextWatermark for when there is (0.4.0 review C2).
      const ask = async (c: number) =>
        (await service.docs.get({
          p: POST_COLLECTION,
          f: INDEX_FIELDS,
          o: '_modified(desc)',
          c,
          ...(editedThrough ? { modifiedAfter: editedThrough } : {}),
        })) as BlogRef[] | Error
      let limit = count
      let recent = await ask(limit)
      // A full page since the watermark may have left out older edits: ask for them all.
      if (editedThrough && Array.isArray(recent) && recent.length >= limit) {
        limit = FULL_INDEX
        recent = await ask(limit)
      }
      if (!Array.isArray(recent)) return
      editedThrough = nextWatermark(editedThrough, recent, limit)
      const byPath = new Map(recent.map((ref) => [ref._path, ref]))
      // A new array, assigned whole: the index's own array is live state (#3747).
      const merged = [
        ...recent,
        ...blog.index.value.filter((ref) => !byPath.has(ref._path)),
      ]
      blog.index.value = merged
      if (localStorage.getItem('blog-index-cache')) {
        localStorage.setItem('blog-index-cache', JSON.stringify(merged))
        saveEditedThrough()
      }
      blog.filterIndex()
    },
    route: '/blog',
    linkFromRef(ref: BlogRef): string {
      const date = ref.date != '' ? new Date(ref.date as string) : new Date()
      return `${blog.route}/${date.getFullYear()}/${
        date.getMonth() + 1
      }/${date.getDate()}/${ref.path}`
    },
    async getIndex(c = 30, skipPrefetched = false): Promise<BlogPost[]> {
      const recentPosts = await getPrefetchedDoc('recentPosts', false)
      if (!skipPrefetched && recentPosts && recentPosts.length >= c) {
        return recentPosts
      }
      const roles = app.user.roles.value || []
      const o =
        roles.includes('author') || roles.includes('editor') ? '' : 'date(desc)'
      return await service.docs.get({
        p: POST_COLLECTION,
        f: INDEX_FIELDS,
        o,
        c,
      })
    },
    async restoreIndexCache() {
      const cached = JSON.parse(
        localStorage.getItem('blog-index-cache') || '[]'
      )
      // The cache's watermark comes with it, and only with it.
      editedThrough = cached.length
        ? localStorage.getItem(EDITED_THROUGH) ?? undefined
        : undefined
      for (const item of cached) {
        if (!blog.index.find((entry) => entry.path === item.path)) {
          // Cached before posts moved to blog:post (D28).
          blog.index.push(
            item._path ? { ...item, _path: currentPostPath(item._path) } : item
          )
        }
      }
      blog.filterIndex()
    },
    async getLatest(count = 1): Promise<BlogPost[]> {
      const latestPosts = (await getPrefetchedDoc(
        'latestPosts',
        false
      )) as string[]
      if (latestPosts && latestPosts.length >= count) {
        return Promise.all(
          latestPosts
            .slice(0, count)
            .map((path: string) =>
              getPrefetchedDoc(`${POST_COLLECTION}/path=${path}`, false)
            )
        )
      } else {
        console.log(`fetching ${count} latest posts`)
        return await service.docs.get({
          p: POST_COLLECTION,
          c: count,
          o: 'date(desc)',
        })
      }
    },
    async getPost(id?: string): Promise<BlogPost | undefined> {
      let p: string
      if (!id) {
        const [ref] = await blog.getLatest()
        p = ref._path as string
      } else {
        p = `${POST_COLLECTION}/${id}`
      }
      return getPrefetchedDoc(p)
    },
    async onLinkClick(event: Event) {
      event.stopPropagation()
      event.preventDefault()
      const post = getListItem(event.target as HTMLElement)
      if (post.content) {
        blog.currentPost = post
      } else {
        const loaded = await blog.loadPost(
          `${POST_COLLECTION}/path=${post.path}`,
          post.title
        )
        if (!loaded) return
      }
      const path = blog.linkFromRef(blog.currentPost as unknown as BlogRef)
      window.history.pushState({ path }, '', path)
      app.notFound.value = ''
      const blogElement = document.querySelector('xin-blog') as XinBlog
      if (blogElement) {
        blogElement.showPost()
      }
    },
    async postPathFromLocation(): Promise<string | undefined> {
      const path = window.location.pathname
      // This URL was served as a 404 (#3891): it names no post, so show the latest.
      const notFound = (await getPrefetchedDoc('notFound', false)) === path
      let [, , postPath] =
        (!notFound && path.match(/\/blog\/(\d+\/)*([\w-]+)\/?$/)) || []
      if (postPath) {
        return `${POST_COLLECTION}/path=${postPath}`
      }
      const urlParams = new URLSearchParams(window.location.search)
      const postId = notFound ? null : urlParams.get('p')
      if (postId) {
        return `${POST_COLLECTION}/${postId}`
      }
      const latestPosts = await getPrefetchedDoc('latestPosts', false)
      if (latestPosts && latestPosts.length) {
        return `${POST_COLLECTION}/path=${latestPosts[0]}`
      }
    },
    async loadPost(p?: string, title = 'post'): Promise<BlogPost | undefined> {
      if (!p) {
        p = await blog.postPathFromLocation()
        if (!p) {
          return
        }
      }
      const closeNotification = postNotification({
        message: `loading ${title}`,
        type: 'progress',
      })
      const post = await getPrefetchedDoc(p)
      closeNotification()
      // A failed fetch comes back as an Error, not undefined (#3891).
      if (post && !(post instanceof Error)) {
        blog.currentPost = post
        return post as BlogPost
      } else {
        postNotification({
          message: 'load failed',
          type: 'error',
          duration: 2,
        })
      }
    },
    /** `draft`: a post kept in this browser, maybe with unsaved changes, so it has no link until it is saved. */
    async editPost(post?: BlogPost, { draft = false }: { draft?: boolean } = {}) {
      post = tosiValue(post)
      // @ts-ignore-error
      // `...emptyPost` FIRST, always. Every field the editor binds or assigns
      // (`path`, `date`, `summary`, `keywords`, …) must exist on the object,
      // because tosijs THROWS on assignment to a key that is not there:
      //
      //   (proxy.missingKey as any).value = x
      //   -> TypeError: Attempted to assign to readonly property.
      //
      // It does not silently no-op. `savePost` assigns `editorPost.path.value`
      // and `publish`/`unpublish` assign `editorPost.date!.value` — the `!`
      // there was already admitting the field might be absent — so one missing
      // key aborts the save BEFORE the network call, and the post appears to
      // save with nothing happening.
      //
      // Not hypothetical: stored posts predate several of these fields, and at
      // least one production post carries no `date` key at all.
      blog.editorPost = post
        ? {
            ...emptyPost,
            ...post,
            content:
              post.format === 'markdown'
                ? post.content
                : await htmlToMarkdown(post.content),
            format: 'markdown',
          }
        : {
            ...emptyPost,
            author: app.user.name.valueOf(),
            title: 'untitled blog post',
          }
      const editor = xinPostEditor({ post: blog.editorPost }) as XinPostEditor
      // A stored post opened to edit already has a link; a new post or a
      // draft gets one when it is saved (savePost).
      editor.savedLink =
        post && !draft && (post as { _path?: unknown })._path
          ? blog.linkFromRef(post as unknown as BlogRef)
          : ''
      document.body.append(editor)
    },
  },
})

async function initBlog() {
  console.time('post loaded')

  const post = await blog.loadPost()
  if (post) {
    console.timeEnd('post loaded')
  }

  console.time('recent posts loaded')
  // @ts-ignore-error
  const posts = await blog.getLatest(blog.visiblePosts)

  if (!blog.currentPost || blog.currentPost.content.value === '') {
    // @ts-ignore-error
    blog.currentPost = posts[0] || emptyPost
    console.timeEnd('post loaded')
  }

  // @ts-ignore-error
  blog.otherPosts = [...posts]
  console.timeEnd('recent posts loaded')

  console.time('blog index loaded')
  // @ts-ignore-error
  blog.index = await blog.getIndex()
  blog.filterIndex()
  console.timeEnd('blog index loaded')

  blog.restoreIndexCache()
}

initBlog().then(() => {
  console.log('blog loaded')
})

const {
  div,
  h1,
  h2,
  h3,
  p,
  a,
  span,
  img,
  nav,
  label,
  input,
  button,
  textarea,
  template,
  tosiSlot,
  details,
  summary: summaryTag,
} = elements

bindings.date = {
  toDOM(element, dateString) {
    element.textContent = formatBlogDate(dateString)
  },
}

bindings.image = {
  toDOM(element, content) {
    if (!content || !content.match) {
      content = 'no content found'
    }
    const [, src] = featuredImage(content)
    const [, alt] = content.match(/!\[([^\]]+)\]\(.*?\)/) ||
      content.match(/<img[^>]+alt="(.*?)"/) || ['illustration']

    element.textContent = ''
    if (src) {
      element.append(img({ alt: alt, src }))
    }
  },
}

bindings.blogLink = {
  toDOM(element, blogRef) {
    if (blogRef) {
      const link = blog.linkFromRef(blogRef)
      element.setAttribute('href', link)
      element.classList.toggle('draft', !blogRef.date)
    }
  },
}

bindings.visibleIfAuthor = {
  toDOM(element, user) {
    element.classList.toggle('author', user.roles?.includes('author'))
  },
}

bindings.hideCurrentPost = {
  toDOM(element, currentPostPath) {
    const post = getListItem(element)
    if (post.path === currentPostPath) {
      element.setAttribute('hidden', '')
    } else {
      element.removeAttribute('hidden')
    }
  },
}

interface PostParts extends PartsMap {
  html: MarkdownViewer
}

export class XinBlogPost extends Component<PostParts> {
  static preferredTagName = 'xin-blog-post'
  #post = null as BlogPost | null

  get post(): BlogPost | null {
    return this.#post
  }

  set post(post: BlogPost | null) {
    this.#post = post
    this.queueRender()
  }

  get html(): string {
    return this.parts.html.innerHTML
  }

  async getMarkdown(): Promise<string> {
    return htmlToMarkdown(this.parts.html.innerHTML)
  }

  content = () =>
    div(
      div(
        { style: { display: 'flex' } },
        tosiSlot({ name: 'before-title' }),
        h1({
          part: 'title',
          style: { marginTop: 0, flex: '1 1 auto' },
        }),
        tosiSlot()
      ),
      markdownViewer({
        part: 'html',
        didRender(this: MarkdownViewer) {
          LiveExample.insertExamples(this, {
            tosijs,
            tosijsui,
            xinjs: tosijs,
            xinjsui: tosijsui,
          })
        },
      }),
      p(
        { style: { textAlign: 'right', marginTop: vars.xinBlogPad } },
        '— ',
        span({ part: 'author' }),
        ', ',
        span({ part: 'date' })
      )
    )
  render() {
    super.render()

    const { title, html, author, date } = this.parts
    if (this.post) {
      title.textContent = this.post.title
      html.value = this.post.content
      author.textContent = this.post.author
      date.textContent = formatBlogDate(this.post.date)
    }
  }
}

export const xinBlogPost = XinBlogPost.elementCreator()

export class XinBlogPostList extends Component {
  static preferredTagName = 'xin-blog-post-list'
  list = blog.otherPosts

  content = () =>
    div(
      {
        bindList: {
          value: this.list,
          idPath: '_path',
        },
      },
      template(
        div(
          { class: 'post-summary', bindHideCurrentPost: blog.currentPost.path },
          div(
            { class: 'row', style: { alignItems: 'baseline' } },
            a(
              {
                bindBlogLink: '^',
                onClick: blog.onLinkClick,
                style: { flex: '0 0 60%' },
              },
              h3({ bindText: '^.title' })
            ),
            span({ class: 'elastic' }),
            p({ bindDate: '^.date' })
          ),
          div(
            { class: 'row' },
            div({ bindImage: '^.content' }),
            div(
              { class: 'stack' },
              p({ bindText: '^.summary' }),
              p(
                a(
                  { bindBlogLink: '^', onClick: blog.onLinkClick },
                  'Read the post…'
                )
              )
            )
          )
        )
      )
    )
}

export const xinBlogPostList = XinBlogPostList.elementCreator()

export class XinBlog extends Component {
  static preferredTagName = 'xin-blog'
  static lightStyleSpec = {
    'xin-blog, xin-blog-post, xin-blog-search, xin-post-editor': {
      _xinBlogPad: varDefault.pad('10px'),
      _xinBlogBodyBg: varDefault.bodyBg('white'),
      _spacing: varDefault.pad('10px'),
      _tosiTabsSelectedColor: varDefault.brandColor('blue'),
      _tosiTabsBarColor: vars.paleBrandColor,
    },

    ':host [part="menuTrigger"]:not(.author)': {
      visibility: 'hidden',
    },

    ':host [part="showMode"]:not(.author)': {
      display: 'none',
    },

    ':host tosi-sidenav:not([compact]) [part="show-sidebar"]': {
      display: 'none',
    },

    ':host xin-blog-search, :host nav': {
      height: '100%',
    },
  }
  search = () => {
    const nav = this.parts.sidenav as SideNav
    if (nav.compact) {
      nav.contentVisible = false
      this.parts.search.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }

  showPost() {
    const nav = this.parts.sidenav as SideNav
    nav.contentVisible = true
    document.body.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  showBlogMenu = () => {
    popMenu({
      target: this.parts.menuTrigger as HTMLElement,
      menuItems: [
        {
          icon: 'filePlus',
          caption: 'New Post',
          action() {
            blog.editPost()
          },
        },
        {
          icon: 'file',
          caption: 'Reopen Draft',
          enabled: () => !!localStorage.getItem('xin-blog-editor-post'),
          action() {
            const draft = JSON.parse(
              localStorage.getItem('xin-blog-editor-post') || '{}'
            )
            // A draft kept from before posts moved to blog:post (D28) must
            // save to the new collection, not the retired one.
            blog.editPost(
              draft._path
                ? { ...draft, _path: currentPostPath(draft._path) }
                : draft,
              { draft: true }
            )
          },
        },
        {
          icon: 'edit',
          caption: 'Edit Post',
          enabled: () => !!blog.currentPost.content,
          action() {
            // @ts-ignore-error
            blog.editPost(blog.currentPost)
          },
        },
        null,
        toggleAssetManagerItem(),
      ],
    })
  }

  connectedCallback() {
    super.connectedCallback()

    window.addEventListener('popstate', () => {
      blog.loadPost()
    })
  }

  content = () =>
    sideNav(
      {
        part: 'sidenav',
        navSize: 250,
        minSize: 700,
        style: {
          flex: '1 1 auto',
          overflow: 'hidden',
        },
      },
      div(
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            padding: vars.xinBlogPad,
            gap: vars.xinBlogPad,
          },
        },
        xinBlogPost(
          {
            post: blog.currentPost,
          },
          button(
            {
              part: 'show-sidebar',
              slot: 'before-title',
              class: 'iconic',
              style: {
                marginLeft: vars.xinBlogPad_100,
              },
              title: 'show navigation',
              onClick: this.search,
            },
            icons.chevronLeft()
          ),
          button(
            {
              part: 'menuTrigger',
              title: 'Blog Menu',
              class: 'iconic',
              onClick: this.showBlogMenu,
              bindVisibleIfAuthor: app.user,
              style: {
                marginRight: vars.xinBlogPad_100,
              },
            },
            icons.blog()
          )
        ),
        h2('Recent Posts'),
        xinBlogPostList()
      ),
      xinBlogSearch({ part: 'search', slot: 'nav' })
    )
}

export const xinBlog = XinBlog.elementCreator()

export class XinBlogSearch extends Component {
  static preferredTagName = 'xin-blog-search'
  loadIndex = async () => {
    const closeNotification = postNotification({
      message: `downloading full index`,
      type: 'progress',
    })
    const full = await blog.getIndex(FULL_INDEX, true)
    // @ts-ignore-error
    blog.index = full
    // Every post, drafts included, only for an author or editor (getIndex).
    const roles = app.user.roles.value || []
    editedThrough =
      roles.includes('author') || roles.includes('editor')
        ? watermarkOfListing(full, FULL_INDEX)
        : undefined
    localStorage.setItem(
      'blog-index-cache',
      JSON.stringify(blog.index.valueOf())
    )
    saveEditedThrough()
    blog.filterIndex()
    closeNotification()
    ;(this.parts.searchField as HTMLInputElement).placeholder =
      'search all posts'
    ;(this.parts.downloadIndex as HTMLButtonElement).remove()
  }

  content = () =>
    nav(
      {
        class: 'responsive-stack padded',
        style: {
          _baseWidth: vars.listWidth,
        },
      },
      div(
        {
          class: 'responsive-stack',
          style: {
            flex: `0 0 calc(100vh - 82px - ${vars.xinBlogPad200})`,
            gap: vars.xinBlogPad,
          },
        },
        div(
          {
            style: {
              display: 'flex',
            },
          },
          input({
            part: 'searchField',
            placeholder: 'search recent posts',
            type: 'search',
            style: {
              margin: '2px',
              minWidth: '10px',
              flex: '1 1 auto',
            },
            onInput(event: Event) {
              blog.filterIndex((event.target as HTMLInputElement).value)
            },
          }),
          button(
            {
              title: 'Download Full Index',
              part: 'downloadIndex',
              class: 'iconic',
              style: {
                flex: '0 0 36px',
                height: '36px',
                lineHeight: '36px',
              },
              onClick: this.loadIndex,
            },
            icons.downloadCloud()
          )
        ),
        tosiSegmented('Show', {
          part: 'showMode',
          value: 'published',
          choices: 'published,drafts',
          bindValue: blog.indexVisible,
          bindVisibleIfAuthor: app.user,
          onChange() {
            blog.filterIndex()
            if (blog.indexVisible.valueOf() === 'drafts') {
              blog.refreshRecentlyEdited()
            }
          },
          style: {
            _segmentedOptionCurrentBackground: vars.brandColor,
            _segmentedOptionCurrentColor: vars.brandTextColor,
          },
        }),
        div(
          {
            class: 'stack elastic',
            style: {
              overflowY: 'auto',
            },
            bindList: {
              value: blog.filtered,
              idPath: '_path',
              // Every post is rendered, so the browser's find and the scroll position see the
              // whole archive; virtualizing it is a follow-up once its rows have a fixed height.
              nonVirtualReason:
                'the full archive list, searchable with the browser’s find',
            },
          },
          template(
            a({
              class: 'nopad nomargin nowrap ellipsis rigid',
              bindText: '^.title',
              bindBlogLink: '^',
              onClick: blog.onLinkClick,
            })
          )
        )
      )
    )
}

export const xinBlogSearch = XinBlogSearch.elementCreator()

interface PostEditorParts extends PartsMap {
  title: HTMLInputElement
  source: CodeEditor
  preview: XinBlogPost
  tabSelector: TabSelector
  proofBar: HTMLDivElement
  summaryPrompt: HTMLTextAreaElement
}

/**
 * The summary prompt is site config (`config/blog-prompts`, field `summary`):
 * admin-writable, publicly readable like all config, so it follows the author
 * across devices. The post's markdown is appended after it.
 */
const PROMPTS_DOC = 'config/blog-prompts'
const DEFAULT_SUMMARY_PROMPT =
  'Please write a short teaser paragraph for the following blog post in the style of the author. The post is provided below in markdown format:'

/** Why /gen failed, in words an author can act on. */
const genFailure = (e: unknown): string => {
  const message = e instanceof Error ? e.message : String(e ?? '')
  if (/402|credits are depleted/i.test(message)) {
    return 'the Gemini account is out of prepaid credits (top up in AI Studio → Billing)'
  }
  return (
    message.replace(/^Generation failed:\s*/, '').slice(0, 200) ||
    'unknown error'
  )
}

// The live CodeMirror EditorView, as exposed by <tosi-code>.editor — derived from
// the element's own type so we never import @codemirror (which would load a second
// instance; see tosijs-ui#131).
type CmView = NonNullable<CodeEditor['editor']>

export class XinPostEditor extends Component<PostEditorParts> {
  static preferredTagName = 'xin-post-editor'
  static lightStyleSpec = {
    ':host label': {
      display: 'flex',
      flexDirection: 'column',
      gap: vars.xinBlogPad50,
      margin: `${vars.xinBlogPad50} 0`,
      alignItems: 'stretch',
    },
    ':host textarea': {
      width: '100%',
      resize: 'vertical',
      minHeight: '200px',
      fontFamily: vars.codeFont,
      fontSize: '16px',
    },
    ':host tosi-code': {
      fontFamily: vars.codeFont,
    },
    // was .ace-tooltip before tosijs-ui 1.7 swapped ACE for CodeMirror 6
    '.cm-tooltip': {
      maxWidth: 300,
      wordWrap: 'break-word',
      whiteSpace: 'pre-wrap !important',
    },
    ':host input': {
      margin: '2px',
    },
    ':host tosi-rich-text [part=doc]': {
      overflowY: 'auto',
      padding: vars.xinBlogPad,
    },
  }
  // The resolved doc path, remembered across re-saves within this editor session
  // (a generated `_path` cannot be written back onto the editorPost proxy).
  #path = ''
  /** The saved post's link (`linkFromRef`), or '' until it has been saved: what Copy Link copies. */
  savedLink = ''

  #editorExtended = false
  // editor text captured when a proofread diff opens: the pre-proofread text (so
  // Cancel can restore it) and the full proofread revision (so Apply can infer,
  // from before + revised + resolved, which side of each hunk the reviewer chose).
  #proofBefore = ''
  #proofRevised = ''
  /**
   * True while the proofreading diff is open for review.
   *
   * This is a DATA-LOSS guard, not cosmetics. While the diff is open,
   * `source.value` holds the model's full revision (that is what the overlay
   * diffs against `source.original`), and the reviewer's decisions are not
   * applied until Apply. The overlay renders inside `<tosi-code>`'s shadow root
   * and covers only the EDITOR — the tab strip and the editor menu stay live —
   * so every action that reads `source.value` and persists it would silently
   * commit the un-reviewed rewrite over the author's text, with a success toast.
   * Re-running Proofread would additionally overwrite `#proofBefore`, making the
   * author's original unrecoverable.
   */
  #proofOpen = false

  /** Refuse an action that would persist or destroy un-reviewed proofread text. */
  #blockedByProofread = (what: string): boolean => {
    if (!this.#proofOpen) return false
    postNotification({
      type: 'warn',
      message: `Finish reviewing the proofreading suggestions first (Apply or Cancel) before ${what}.`,
      duration: 4,
    })
    return true
  }

  connectedCallback() {
    super.connectedCallback()
    this.#installCaret()
    // Back in the page after leaving it: watch again (#installCaret runs once).
    if (this.#editorExtended) this.#watchBodyClass()
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this.#bodyClassObserver?.disconnect()
  }

  // ── Margin annotations (no @codemirror import) ───────────────────────────
  // Plain DOM markers positioned over the editor via the live EditorView's OWN
  // geometry (`coordsAtPos`) and DOM (`.dom` / `.scrollDOM`). A CM gutter would
  // need `gutter()` from @codemirror/view *in this app*, which loads a second
  // module instance and crashes the editor (see tosijs-ui#131). This reads only
  // the EditorView the editor already exposes, so it imports nothing and can't
  // collide. Markers track their line: repositioned on scroll/resize, hidden
  // when the line scrolls out of the rendered viewport.
  #annoLayer: HTMLDivElement | null = null
  #annos: Array<{ line: number; el: HTMLElement }> = []

  #ensureAnnoLayer = (view: CmView): HTMLDivElement => {
    if (this.#annoLayer && this.#annoLayer.isConnected) return this.#annoLayer
    const layer = document.createElement('div')
    Object.assign(layer.style, {
      position: 'absolute',
      inset: '0',
      pointerEvents: 'none',
      overflow: 'hidden',
    })
    // .cm-editor is position:relative, so an absolute child anchors to it.
    view.dom.appendChild(layer)
    this.#annoLayer = layer
    const reposition = () => this.#repositionAnnos(view)
    view.scrollDOM.addEventListener('scroll', reposition, { passive: true })
    // editing shifts line positions; contentDOM 'input' bubbles typing/paste
    view.contentDOM.addEventListener('input', reposition)
    new ResizeObserver(reposition).observe(view.dom)
    return layer
  }

  #clearAnnotations = () => {
    for (const a of this.#annos) a.el.remove()
    this.#annos = []
  }

  #repositionAnnos = (view: CmView) => {
    const editorRect = view.dom.getBoundingClientRect()
    for (const a of this.#annos) {
      const lineNo = Math.min(Math.max(a.line, 1), view.state.doc.lines)
      const coords = view.coordsAtPos(view.state.doc.line(lineNo).from)
      if (!coords) {
        a.el.style.display = 'none'
        continue
      }
      a.el.style.display = ''
      a.el.style.top = `${coords.top - editorRect.top}px`
    }
  }

  addLineAnnotation = (
    line: number,
    opts: { icon: Element; title: string; color?: string; bg?: string },
    tries = 0
  ) => {
    const view = this.parts.source.editor
    if (!view) {
      if (tries < 40) {
        setTimeout(() => this.addLineAnnotation(line, opts, tries + 1), 75)
      }
      return
    }
    const layer = this.#ensureAnnoLayer(view)
    const el = document.createElement('div')
    el.title = opts.title
    // tosijs-ui icons stroke with currentColor; size explicitly (raw icon SVGs may
    // carry their own width/height attributes, which CSS width/height overrides)
    const icon = opts.icon as SVGElement
    icon.style.setProperty('--tosi-icon-size', '15px')
    icon.style.width = '15px'
    icon.style.height = '15px'
    icon.style.display = 'block'
    el.appendChild(icon)
    Object.assign(el.style, {
      position: 'absolute',
      right: '6px',
      display: 'flex',
      alignItems: 'center',
      padding: '2px',
      borderRadius: '3px',
      background: opts.bg ?? 'rgba(255,179,0,0.18)',
      color: opts.color ?? '#ffb300',
      pointerEvents: 'auto',
      cursor: 'help',
    })
    layer.appendChild(el)
    this.#annos.push({ line, el })
    this.#repositionAnnos(view)
  }

  // tosijs-ui doesn't colour the CM6 caret, so it defaults to dark — invisible on
  // our dark editor bg. Inject a shadow-root style with `!important` (beats CM6's
  // own StyleModule) + an explicit light colour. The rule applies whenever the
  // cursor renders, so it doesn't depend on the (lazy) editor being loaded yet —
  // we only need the <tosi-code> shadow root to exist.
  #installCaret = (tries = 0) => {
    const source = this.parts.source
    const sr = source && source.shadowRoot
    if (!sr) {
      if (tries < 40) setTimeout(() => this.#installCaret(tries + 1), 75)
      return
    }
    if (this.#editorExtended) return
    this.#editorExtended = true
    const st = document.createElement('style')
    st.textContent =
      '.cm-cursor, .cm-cursor-primary { border-left-color: var(--text-color, #fbfbfb) !important; border-left-width: 2px !important; }'
    sr.appendChild(st)
    this.#lightenTokens()
    this.#watchBodyClass()
  }

  // A dark-mode toggle remounts the light style, so the tokens are lightened
  // again on every <body> class change, while this editor is in the page. The
  // observer is disconnected when it leaves (0.4.0 review C8): it used to live
  // forever, holding each closed editor and its CodeMirror, and re-lightening
  // all of them on every toggle.
  #bodyClassObserver: MutationObserver | null = null
  #watchBodyClass = () => {
    this.#bodyClassObserver ??= new MutationObserver(() =>
      setTimeout(this.#lightenTokens, 100)
    )
    this.#bodyClassObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['class'],
    })
  }

  // Our editor is dark in both page modes, but tosijs-ui picks CodeMirror's
  // LIGHT token colours unless <body> has `darkmode`: URLs (#219) and Markdown
  // punctuation (#404740) came out dark on dark. Lighten every dark token colour
  // in the editor's stylesheets, keeping its hue. The class names are generated,
  // so match on the rules themselves. The editor loads lazily, and the light
  // style mounts again on a dark-mode toggle, hence the retries and the observer.
  #lightenTokens = (tries = 0) => {
    const sr = this.parts.source?.shadowRoot
    if (!sr) return
    const sheets = [
      ...sr.adoptedStyleSheets,
      ...Array.from(sr.querySelectorAll('style'), (s) => s.sheet),
    ]
    let tokenRules = 0
    for (const sheet of sheets) {
      for (const rule of Array.from(sheet?.cssRules ?? [])) {
        if (
          !(rule instanceof CSSStyleRule) ||
          !/^\.ͼ\w+$/.test(rule.selectorText)
        )
          continue
        const rgb = rule.style.color.match(/^rgba?\((\d+), (\d+), (\d+)/)
        if (!rgb) continue
        tokenRules++
        const [r, g, b] = rgb.slice(1).map(Number)
        if (0.299 * r + 0.587 * g + 0.114 * b < 128) {
          rule.style.color = `color-mix(in oklab, ${rule.style.color} 40%, white)`
        }
      }
    }
    if (!tokenRules && tries < 40)
      setTimeout(() => this.#lightenTokens(tries + 1), 150)
  }

  updateContent = () => {
    const { source, preview } = this.parts

    blog.editorPost.content.value = source.value
    preview.post = { ...(tosiValue(blog.editorPost) as unknown as BlogPost) }
  }

  tabChanged = (event: Event) => {
    if (!(event.target instanceof TabSelector)) {
      return
    }

    if (this.parts.tabSelector.value > 0) {
      const { source, preview } = this.parts

      blog.editorPost.content.value = source.value
      preview.post = { ...(tosiValue(blog.editorPost) as unknown as BlogPost) }
    }
  }

  closeEditor = () => {
    if (this.#blockedByProofread('closing the editor')) return
    const { source } = this.parts
    blog.editorPost.content.value = source.value

    localStorage.setItem(
      'xin-blog-editor-post',
      JSON.stringify(blog.editorPost.valueOf())
    )
    this.remove()
  }

  /**
   * Copy server-authoritative fields from a saved document into the editor.
   *
   * Only touches metadata the endpoint owns or derives — never `content`, which
   * the author may have kept typing while the save was in flight.
   *
   * Assignment goes through `.value` on the live proxy, and tosijs THROWS when
   * the key is absent ("Attempted to assign to readonly property") rather than
   * no-opping, so each field is checked first. `editPost` now seeds from
   * `emptyPost` so they should all be present; this stays defensive because a
   * throw here would land *after* a successful save, which is the worst place
   * for one — the write succeeded and the UI would report failure.
   */
  #reconcileEditorFrom = (saved: Record<string, unknown>) => {
    const target = blog.editorPost as unknown as Record<
      string,
      { value: unknown } | undefined
    >
    for (const field of ['path', 'date', 'summary'] as const) {
      const next = saved[field]
      if (next === undefined) continue
      const slot = target[field]
      if (slot === undefined) continue
      try {
        slot.value = next
      } catch (e) {
        console.error(`could not reconcile ${field} after save`, e)
      }
    }
  }

  savePost = async () => {
    if (this.#blockedByProofread('saving')) return
    const { source } = this.parts
    blog.editorPost.content.value = source.value
    this.updateContent()

    // Resolve the path from the UNWRAPPED post. The bug was the old guard
    // `if (!blog.editorPost._path)`: read straight off the live proxy, `_path`
    // is a *boxed* value (an object → always truthy), so the guard never fired,
    // a new post's path was never generated, and `p` went out empty → 400
    // "missing path". tosiValue() gives a clean plain object with primitive
    // leaves (undefined for a missing key), so resolve/generate the path from
    // that, remember it on the component for re-saves, and pass it explicitly.
    //
    // tosiValue() is NOT a copy: it is the proxy's underlying object. Writing
    // `data.path` on it changed the editor's state with no notification, so the
    // `.value =` below (and the reconcile after the save) saw "no change" and
    // the Path input never repainted (#3747; reproduced on serve:local). Copy it.
    const data = structuredClone(tosiValue(blog.editorPost)) as any

    // Resolve the doc path: an existing post's `_path`, one we created earlier
    // this session, else a fresh id for a brand-new post. (Scalars read off the
    // live proxy are boxed/always-truthy — hence tosiValue and this.#path.)
    let path = (data._path as string) || this.#path
    const method: ServiceRequestType = path ? 'put' : 'post'
    if (!path) {
      path = `${POST_COLLECTION}/${randomID()}`
    }
    data._path = path

    // Ensure a URL slug. A new post has an empty `path`; without one the permalink
    // becomes /undefined and the post can't be found by its slug. Generate from
    // the title when empty; a URL-safe path the author has (or a legacy post
    // carries) is kept EXACTLY — see resolvePostPath.
    data.path = resolvePostPath(data.path, data.title)
    // reflect the resolved slug in the Metadata field
    ;(blog.editorPost.path as any).value = data.path

    const closeNotification = postNotification({
      message: `saving ${data.title}`,
      type: 'progress',
    })
    localStorage.setItem('xin-blog-editor-post', JSON.stringify(data))
    const result = await service.doc[method]({ p: path, data })
    closeNotification()
    if (result instanceof Error) {
      // The server enforces unique title/path — surface that clearly instead of
      // the raw message.
      const msg = result.toString()
      postNotification({
        type: 'error',
        message: /unique/i.test(msg)
          ? /"title"/.test(msg)
            ? 'Another post already has this title — change it and save again.'
            : `The slug "${data.path}" is already taken — change it and save again.`
          : msg,
      })
      return
    }
    // remember the path only on SUCCESS, so a failed create isn't retried as a PUT
    this.#path = path
    localStorage.removeItem('xin-blog-editor-post')
    // Reflect the save in the underlying open post: drop stale prefetch entries,
    // fetch the canonical doc fresh, update currentPost, and set the address bar.
    if (window.prefetched) {
      delete window.prefetched[path]
      if (data.path) {
        delete window.prefetched[`${POST_COLLECTION}/path=${data.path}`]
      }
    }
    const fresh = await service.doc.get({ p: path })
    const savedPost = fresh instanceof Error || !fresh ? data : fresh
    // @ts-ignore-error currentPost accepts a plain post object
    blog.currentPost = savedPost

    // Reconcile the EDITOR with what was actually stored.
    //
    // Until now the editor only ever held the client's *guess* at the saved
    // shape: `savePost` assigns its computed slug before the request and nothing
    // ever reads the response back. Two ways that goes wrong:
    //
    //   - the server can compute a different slug. `blog.ts`'s validate uses
    //     `title.toLocaleLowerCase().replace(/[^\w]+/g, '-')`, which keeps
    //     underscores and leaves trailing hyphens; the client's `slugify` strips
    //     diacritics, trims hyphens and caps at 80 characters. They agree on
    //     simple titles and diverge on real ones.
    //   - any field the endpoint stamps or derives (`_created`, `_modified`) is
    //     invisible to the editor until a reload.
    //
    // The stored document is the authority, so read it back. Reported symptom:
    // Path stayed blank in Metadata after saving a new post even though the URL
    // updated correctly — i.e. the slug existed everywhere except the editor.
    this.#reconcileEditorFrom(savedPost as Record<string, unknown>)
    // savedPost is a plain object, so linkFromRef reads primitive path/date — no
    // /undefined. Guard against a draft with no date producing NaN in the URL.
    try {
      const link = blog.linkFromRef(savedPost as unknown as BlogRef)
      if (link && !link.includes('/undefined') && !link.includes('NaN')) {
        window.history.pushState({ path: link }, '', link)
        this.savedLink = link
      }
    } catch (e) {
      console.error('failed to set post url', e)
    }
  }

  unpublish = () => {
    blog.editorPost.date!.value = UNPUBLISHED_DATE
  }

  proofread = async () => {
    if (this.#blockedByProofread('starting another proofread')) return
    const { source } = this.parts
    const md = this.fullPostMarkdown()
    const close = postNotification({
      message: 'Proofreading & fact-checking…',
      type: 'progress',
    })
    let revised = ''
    try {
      const res = await service.gen.post({
        modelId: 'gemini-2.5-pro',
        prompt:
          'You are a meticulous copy editor and fact-checker. Below is a blog post in ' +
          'Markdown; the title is the H1 at the top (given for context).\n\n' +
          'Return a corrected and improved version of the post BODY only — do NOT include ' +
          'the H1 title line. Fix spelling, grammar, punctuation and clarity; tighten weak ' +
          'phrasing; verify factual claims and any URLs and correct anything that is wrong; ' +
          "preserve the author's voice, meaning and ALL Markdown formatting including code " +
          'blocks (never alter code). Output ONLY the revised body Markdown — no preamble, ' +
          'no commentary, and do not wrap the whole thing in a code fence.\n\n' +
          md,
      })
      close()
      if (res instanceof Error) throw res
      revised = String(res?.text ?? '')
        .trim()
        // drop a stray leading title heading if the model echoed one
        .replace(/^#[^\n]*\n+/, '')
        .trim()
    } catch (e) {
      close()
      console.error('proofread failed', e)
      postNotification({
        type: 'error',
        message: `Proofreading failed: ${genFailure(e)}`,
      })
      return
    }
    if (!revised || revised === source.value.trim()) {
      postNotification({
        type: 'success',
        message: 'No changes suggested',
        duration: 3,
      })
      return
    }
    this.openProofreadDiff(revised)
  }

  // Show the proofreader's revision as a resolvable diff, rendered IN PLACE by the
  // editor's own diff overlay (tosi-code 1.12.8: click a side of any change to pick
  // it, with word-level highlighting). The overlay compares `source.original` vs
  // `source.value`; on `showDiff(false)` the resolved text lands back in
  // `source.value`. We put the reviewer's own text on the `original` side and the
  // revision on the `value` side, so unresolved hunks default to accepting the
  // suggestion and the reviewer reverts the ones they'd rather keep.
  openProofreadDiff = (revised: string) => {
    const source = this.parts.source
    this.#proofBefore = source.value
    this.#proofRevised = revised
    source.original = this.#proofBefore
    source.diffResolvable = true
    source.diffOriginalLabel = 'Yours'
    source.diffModifiedLabel = 'Proofread'
    source.value = revised
    source.showDiff(true)
    this.#proofOpen = true
    this.parts.proofBar.style.display = 'flex'
  }

  // Commit the reviewer's resolutions: close the overlay (which writes the resolved
  // text into `source.value`), persist it, and annotate every hunk — green check for
  // an accepted suggestion, red x for one the reviewer rejected. We infer each
  // hunk's choice from before + revised + the resolved result (the overlay doesn't
  // report them), then pin a note to its line in the resolved text.
  applyProofread = () => {
    const source = this.parts.source
    source.showDiff(false)
    this.#proofOpen = false
    this.parts.proofBar.style.display = 'none'
    const after = source.value
    blog.editorPost.content.value = after
    try {
      const resolutions = inferResolutions(
        this.#proofBefore,
        this.#proofRevised,
        after
      )
      this.applyProofNotes(
        computeProofNotes(this.#proofBefore, this.#proofRevised, resolutions)
      )
    } catch (e) {
      console.error('proof notes failed', e)
    }
    postNotification({
      type: 'success',
      message: 'Proofreading edits applied',
      duration: 2,
    })
  }

  // Discard the suggestions. `showDiff(false)` always applies the overlay's current
  // resolution to `source.value`, so restore the captured pre-proofread text after.
  cancelProofread = () => {
    const source = this.parts.source
    source.showDiff(false)
    source.value = this.#proofBefore
    blog.editorPost.content.value = this.#proofBefore
    this.#proofOpen = false
    this.parts.proofBar.style.display = 'none'
  }

  // Render each landed proofreading edit as a margin annotation over the editor
  // (DOM overlay via addLineAnnotation — no @codemirror import). Session-scoped:
  // cleared and re-rendered on each Apply, not persisted.
  applyProofNotes = (notes: ProofNote[]) => {
    this.#clearAnnotations()
    for (const note of notes) {
      const accepted = note.accepted
      const title = accepted
        ? 'Proofreader edit — accepted' +
          (note.removed ? `\n\nwas:\n${note.removed}` : '') +
          (note.added ? `\n\nnow:\n${note.added}` : '')
        : 'Proofreader suggestion — rejected' +
          (note.removed ? `\n\nkept:\n${note.removed}` : '') +
          (note.added ? `\n\ndeclined:\n${note.added}` : '')
      this.addLineAnnotation(note.fromLine + 1, {
        icon: accepted ? icons.check() : icons.x(),
        title,
        color: accepted ? '#22c55e' : '#ef4444',
        bg: accepted ? 'rgba(34,197,94,0.18)' : 'rgba(239,68,68,0.18)',
      })
    }
    console.info(`[proofread] ${notes.length} margin note(s) rendered`)
  }

  loadSummaryPrompt = async (): Promise<string> => {
    const doc = await service.doc.get({ p: PROMPTS_DOC })
    const stored =
      !(doc instanceof Error) && typeof doc?.summary === 'string'
        ? doc.summary.trim()
        : ''
    const prompt = stored || DEFAULT_SUMMARY_PROMPT
    this.parts.summaryPrompt.value = prompt
    return prompt
  }

  saveSummaryPrompt = async () => {
    const summary = this.parts.summaryPrompt.value.trim()
    if (!summary) {
      postNotification({ type: 'error', message: 'The prompt is empty.' })
      return
    }
    let result = await service.doc.put({ p: PROMPTS_DOC, data: { summary } })
    if (result instanceof Error) {
      // First save on this site: the document does not exist yet.
      result = await service.doc.post({ p: PROMPTS_DOC, data: { summary } })
    }
    postNotification(
      result instanceof Error
        ? { type: 'error', message: `Prompt not saved: ${result.message}` }
        : { type: 'success', message: 'Summary prompt saved', duration: 2 }
    )
  }

  summarize = async () => {
    if (this.#blockedByProofread('generating a summary')) return
    const content = this.parts.source.value
    const close = postNotification({
      message: 'Summarizing…',
      type: 'progress',
    })
    let text = ''
    let failure = ''
    try {
      const prompt =
        this.parts.summaryPrompt.value.trim() ||
        (await this.loadSummaryPrompt())
      const res = await service.gen.post({ prompt: `${prompt}\n\n${content}` })
      if (res instanceof Error) failure = genFailure(res)
      else text = String(res?.text ?? '').trim()
      if (!text && !failure) failure = 'the model returned nothing'
    } catch (e) {
      failure = genFailure(e)
    } finally {
      close()
    }
    // A failure used to land here as `summary = undefined`, with no message:
    // it looked like success and left the field empty.
    if (failure) {
      postNotification({ type: 'error', message: `Summary failed: ${failure}` })
      return
    }
    ;(blog.editorPost.summary as any).value = text
  }

  convertToMarkdown = async () => {
    if (this.#blockedByProofread('converting to markdown')) return
    this.parts.source.value = await this.parts.preview.getMarkdown()
    this.parts.tabSelector.value = 0
  }

  publishNow = () => {
    blog.editorPost.date!.value = new Date().toISOString()
  }

  // The whole post as markdown, with the title as an H1 on top. Shared by the
  // "Copy as Markdown" action and (soon) the proofreader.
  fullPostMarkdown = (): string => {
    const title = this.parts.title.value.trim()
    const body = this.parts.source.value
    return title ? `# ${title}\n\n${body}` : body
  }

  /** The saved post's link, absolute, on the clipboard: for sending a post (published or not) out for feedback. */
  copyLink = async () => {
    const link = shareableLink(this.savedLink, window.location.origin)
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      postNotification({
        type: 'success',
        message: copiedLinkMessage(tosiValue(blog.editorPost.date)),
        duration: 4,
      })
    } catch (e) {
      console.error('clipboard write failed', e)
      postNotification({ type: 'error', message: `Copy failed: ${link}` })
    }
  }

  copyAsMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(this.fullPostMarkdown())
      postNotification({
        type: 'success',
        message: 'Post copied as Markdown',
        duration: 2,
      })
    } catch (e) {
      console.error('clipboard write failed', e)
      postNotification({
        type: 'error',
        message: 'Copy failed — clipboard unavailable',
      })
    }
  }

  showEditorMenu = () => {
    popMenu({
      target: this.parts.menuTrigger as HTMLElement,
      menuItems: [
        toggleAssetManagerItem(),
        {
          caption: 'Proofread',
          icon: 'checkCircle',
          action: this.proofread,
        },
        {
          caption: 'Copy as Markdown',
          icon: 'copy',
          action: this.copyAsMarkdown,
        },
        {
          caption: 'Copy Link',
          icon: 'link',
          // Only once saved: before that there is nothing at the link.
          enabled: () => shareableLink(this.savedLink, window.location.origin) !== '',
          action: this.copyLink,
        },
        {
          caption: 'Save',
          icon: 'uploadCloud',
          action: this.savePost,
        },
        null,
        {
          caption: 'Close',
          icon: 'x',
          action: this.closeEditor,
        },
      ],
    })
  }

  content = () =>
    div(
      {
        style: {
          position: 'fixed',
          background: vars.xinBlogBodyBg,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          gap: vars.xinBlogPad,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
        },
      },
      tabSelector(
        {
          part: 'tabSelector',
          style: {
            flex: '1 1 auto',
            // `minHeight: 0` — this is the one that actually fixes "the title
            // disappears when you paste a slab of text", and it is not obvious.
            //
            // The title was never SHRINKING, so `flex-shrink: 0` on it changed
            // nothing. It was being SCROLLED out of view: the wrapper above is
            // `position:fixed` inset-0 with `overflowY:auto`, and a flex item
            // defaults to `min-height:auto`, which refuses to shrink below its
            // content. A big paste blows up CodeMirror's intrinsic height, this
            // item grows to match, the wrapper becomes scrollable, and the
            // browser scrolls it to keep the caret visible — taking the title
            // off the top of the screen.
            //
            // Breaking the `min-height:auto` chain (here AND on the editor
            // itself) keeps the panel inside the viewport so CodeMirror's own
            // scroller handles long content and nothing above it ever moves.
            minHeight: 0,
          },
          onChange: this.tabChanged,
        },
        button(
          {
            slot: 'after-tabs',
            part: 'menuTrigger',
            title: 'Editor Menu',
            class: 'iconic',
            onClick: this.showEditorMenu,
            style: {
              height: '40px',
              lineHeight: '40px',
            },
          },
          icons.chevronDown()
        ),
        div(
          {
            name: 'Markdown',
            style: {
              height: '100%',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'stretch',
              gap: vars.xinBlogPad50,
            },
          },
          input({
            part: 'title',
            bindValue: blog.editorPost.title,
            style: {
              marginTop: vars.xinBlogPad50,
              // This is a flex child of a column that also contains the editor,
              // which grows without bound as you type. Without this the title
              // input is the thing that gives — it shrinks to a sliver and then
              // to nothing once the content fills the pane.
              flexShrink: 0,
            },
          }),
          // Shown only while a proofread diff is open in the editor below. The diff
          // overlay covers the editor (its own shadow), not this bar, so Apply/Cancel
          // stay reachable above it.
          // Hidden via inline `display:none` (not `hidden`): the `.row` class sets
          // `display:flex`, which beats the UA `[hidden]{display:none}` rule, so
          // `hidden` alone wouldn't hide it. Toggled by open/apply/cancel below.
          div(
            {
              part: 'proofBar',
              class: 'row',
              style: {
                display: 'none',
                flex: '0 0 auto',
                alignItems: 'center',
                gap: vars.pad50,
              },
            },
            span(
              { class: 'elastic', style: { opacity: '0.8' } },
              'Reviewing proofreading suggestions — click a side of any change to pick it'
            ),
            button('Cancel', { onClick: this.cancelProofread }),
            button('Apply edits', { onClick: this.applyProofread })
          ),
          codeEditor({
            part: 'source',
            value: blog.editorPost.content.valueOf(),
            // posts are markdown; `mode` is part of the surviving 1.7 contract
            mode: 'markdown',
            style: {
              flex: '1 1 auto',
              // `minHeight: 0` is the companion to the title's `flexShrink: 0`,
              // and without it that fix just moves the damage.
              //
              // A flex item defaults to `min-height: auto`, which refuses to
              // shrink below the content's intrinsic height. Paste a slab of
              // text and CodeMirror's intrinsic height jumps, so this item
              // cannot shrink — the column overflows, and since the parent is
              // `height:100%; overflow:hidden` the surplus is CLIPPED. Before
              // the title was pinned it was the title that gave (the reported
              // "heading disappears"); pinned but without this, the bottom of
              // the post would be cut off instead, with no way to scroll to it.
              //
              // `minHeight: 0` lets the item shrink to its flex basis so
              // CodeMirror's own scroller handles the overflow, which is what
              // makes the editor scroll instead of the layout breaking.
              minHeight: 0,
              resize: 'none',
            },
            // NOTE: the ACE-era `options: { wrap: true }` was removed in tosijs-ui
            // 1.7 (CodeMirror 6) — it had been a warn-once no-op, so line wrapping
            // was already off. Configure CM6 via `.editor` (EditorView) if wanted.
          })
        ),
        div(
          { name: 'Preview', style: { padding: vars.xinBlogPad } },
          xinBlogPost({
            part: 'preview',
            post: blog.editorPost,
          })
        ),
        div(
          { name: 'Metadata', style: { padding: vars.xinBlogPad } },
          label(span('Path'), input({ bindValue: blog.editorPost.path })),
          label(
            div(
              {
                class: 'row',
                style: { gap: vars.pad50 },
              },
              span('Publication Date'),
              span({ class: 'elastic' }),
              button('Unpublish', { onClick: this.unpublish }),
              button('Publish Now', { onClick: this.publishNow })
            ),
            input({ part: 'publicationDate', bindValue: blog.editorPost.date })
          ),
          label(
            div(
              {
                class: 'row',
                style: { gap: vars.pad50 },
              },
              span('Summary'),
              span({ class: 'elastic' }),
              button('Generate Summary', {
                onClick: this.summarize,
              })
            ),
            textarea({ bindValue: blog.editorPost.summary })
          ),
          details(
            {
              onToggle: (event: Event) => {
                const open = (event.target as HTMLDetailsElement).open
                if (open && !this.parts.summaryPrompt.value) {
                  this.loadSummaryPrompt()
                }
              },
            },
            summaryTag('Summary prompt'),
            textarea({
              part: 'summaryPrompt',
              rows: 4,
              style: { width: '100%', boxSizing: 'border-box' },
            }),
            div(
              { class: 'row', style: { gap: vars.pad50 } },
              span({ class: 'elastic' }),
              button('Reset to default', {
                onClick: () => {
                  this.parts.summaryPrompt.value = DEFAULT_SUMMARY_PROMPT
                },
              }),
              button('Save prompt', { onClick: this.saveSummaryPrompt })
            )
          )
        )
      )
    )
}

export const xinPostEditor = XinPostEditor.elementCreator()
