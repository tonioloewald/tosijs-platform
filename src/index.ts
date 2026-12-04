import { elements, vars, bindings, tosi } from 'tosijs'
import { icons, popMenu } from 'tosijs-ui'
import './style'
import { blog } from './blog'
import { xinPage } from './page'
import './tosi-esm'
import { theme } from './style'
import { app } from './app'
import * as fb from './firebase'
import { roleManager } from './role-manager'

// Helper to check if user has admin+ role
const isAdmin = (): boolean => {
  const roles = app.user?.roles || []
  return (
    roles.includes('admin') ||
    roles.includes('developer') ||
    roles.includes('owner')
  )
}

const { a, h2, h3, img, button, div, header, main, footer } = elements

declare global {
  interface Window {
    app: typeof app
    blog: typeof blog
    fb: typeof fb
    tosi: typeof tosi
  }
}

window.app = app
window.blog = blog
window.fb = fb
window.tosi = tosi

// Test checklists (practices testing.md): the dev server builds with
// __TOSI_CHECKLIST__ true and marks the pages it serves, and only then is the
// panel loaded. The production build defines it false, so the panel and its
// chunks are not in `dist/` at all.
declare const __TOSI_CHECKLIST__: boolean | undefined
if (
  typeof __TOSI_CHECKLIST__ !== 'undefined' &&
  __TOSI_CHECKLIST__ &&
  (window as unknown as { __tosiChecklist?: boolean }).__tosiChecklist
) {
  import('tosijs-ui/checklist-panel').then(({ watchChecklist }) => watchChecklist())
}

bindings.loading = {
  toDOM(element, truthy) {
    const isLoading =
      !(typeof truthy === 'object' && truthy.valueOf()) && !truthy
    element.classList.toggle('loading', isLoading)
  },
}

// comment
document.body.append(
  main(
    {
      bindLoading: blog.currentPost.content,
    },
    header(
      { class: 'row padded', style: { paddingRight: 0 } },
      a(
        {
          href: '/',
          style: {
            flex: `0 0 ${vars.touchSize}`,
            // dunno why this is needed but without there's a Chrome rendering issue
            maxHeight: vars.touchSize,
          },
        },
        img({
          alt: 'favicon',
          // static asset, not /stored: app-shell chrome shouldn't depend on a
          // Storage round-trip (and seed-production.js never uploads Storage)
          src: '/logo.svg',
          class: 'logo',
        })
      ),
      div(
        { class: 'stack elastic crop' },
        h2({ class: 'nopad nomargin', bindText: app.title }),
        h3({
          class: 'nopad nomargin nowrap ellipsis',
          bindText: app.subtitle,
        })
      ),
      div({ class: 'elastic' }),
      button(
        {
          title: 'Menu',
          class: 'iconic',
          onClick(event: Event) {
            const target = event.target as HTMLButtonElement
            popMenu({
              target,
              menuItems: [
                ...app.pages.value.map((page) => ({
                  icon: page.icon,
                  caption: page.title,
                  action() {
                    app.setPage(page)
                  },
                })),
                ...(app.pages.length > 0 ? [null] : []),
                {
                  caption: 'Theme',
                  menuItems: [
                    {
                      icon: 'sun',
                      caption: 'Light',
                      checked: () => theme.mode.valueOf() === 'light',
                      action() {
                        theme.mode.value = 'light'
                      },
                    },
                    {
                      icon: 'moon',
                      caption: 'Dark',
                      checked: () => theme.mode.valueOf() === 'dark',
                      action() {
                        theme.mode.value = 'dark'
                      },
                    },
                    null,
                    {
                      icon: 'settings',
                      caption: 'System',
                      checked: () => theme.mode.valueOf() === 'system',
                      action() {
                        theme.mode.value = 'system'
                      },
                    },
                  ],
                },
                // Admin tools menu (for admin, developer, owner roles)
                ...(isAdmin()
                  ? [
                      null,
                      {
                        icon: 'users',
                        caption: 'Role Manager',
                        action() {
                          // Only add if not already open
                          if (!document.querySelector('role-manager')) {
                            document.body.append(roleManager())
                          }
                        },
                      },
                    ]
                  : []),
                // Sign in/out
                ...(app.showSignIn.valueOf() || app.fb.getFirebaseUser()
                  ? [
                      null,
                      app.fb.getFirebaseUser()
                        ? {
                            icon: 'logOut',
                            caption: 'Sign Out',
                            action() {
                              app.fb.userSignout()
                            },
                          }
                        : {
                            icon: 'logIn',
                            caption: 'Sign In',
                            action() {
                              app.fb.signinWithGoogle()
                            },
                          },
                    ]
                  : []),
              ],
            })
          },
        },
        icons.chevronDown()
      )
    ),
    // A bad URL is served as the home page with this note (#3891).
    div({
      class: 'padded',
      role: 'status',
      style: { fontSize: '0.875em', opacity: 0.75 },
      bind: {
        value: app.notFound,
        binding: {
          toDOM(element: HTMLElement, path: string) {
            element.hidden = !path
            element.textContent = path
              ? `404: there's nothing at ${path}. Here's the home page instead.`
              : ''
          },
        },
      },
    }),
    xinPage({
      page: app.currentPage,
    }),
    footer(
      {
        class: 'responsive-row padded center-justify',
        style: { position: 'relative' },
      },
      `Copyright ©2003-${new Date().getFullYear()} Tonio Loewald`,
      a(
        {
          title: 'Sandra Bullock is awesome!',
          style: {
            opacity: 0.05,
            textDecoration: 'none',
            position: 'absolute',
            top: 0,
            right: 0,
            padding: vars.pad,
            cursor: 'default',
          },
          onClick() {
            app.showSignIn.value = true
            document.body.querySelector('header')!.scrollIntoView()
          },
        },
        'π'
      )
    )
  )
)

// The server's plain-HTML copy of the page, for fetchers that run no
// JavaScript (#4063). The app renders the page itself, so it goes, in the same
// task as the append above: the browser never paints both.
document.body.querySelectorAll('[data-ssr]').forEach((el) => el.remove())
