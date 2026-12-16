/**
 * The screens shown instead of the application while startup holds it (ADR 0024): the sign-in
 * screen, "Sign in once while online to start", and the moment before either is known.
 *
 * Plain functions over plain values, rendered by `<app-shell>`, which owns the state and follows
 * locale changes, so every `msg()` here follows the language with it.
 *
 * **In-page, not `<wa-page>`.** A focused, single-task moment: one narrow card, centred, with no
 * navigation and no header controls, because nothing behind them is reachable yet. The website's
 * links stay, as on every view: anybody deciding whether to sign in needs the privacy notice.
 *
 * **One status region per screen, always present**, so a retry's answer is announced: a live
 * region that appears together with its words is not (#224). The sign-in panel brings its own.
 *
 * @module
 */

import { msg, str } from '@lit/localize'
import { html, type TemplateResult } from 'lit'
import { renderSignInPanel, type SignInActions, type SignInStep } from './sign-in-dialog.js'
import type { Startup } from './startup.js'

/** What a gate screen needs from the shell. */
export interface GateScreen {
  /** The application icon's URL. */
  readonly brandMark: string
  /** The sign-in panel's step and status line, shared with the dialog. */
  readonly step: SignInStep
  readonly notice: string
  /** What the browser believes about the network; the panel disables what needs one. */
  readonly online: boolean
  readonly actions: SignInActions
  /** Asks the API again: the busy screen's and the offline screen's Try again. */
  readonly onRetry: () => void
  /** A retry is on its way: the button shows it and ignores another press. */
  readonly retrying: boolean
  /** The website's links. */
  readonly siteLinks: TemplateResult
}

/** The card every gate screen shares: the mark, a heading, the screen's own body. */
function card(screen: GateScreen, kind: string, heading: string, body: TemplateResult) {
  return html`<main
    class="wa-stack wa-gap-l wa-align-items-center wa-justify-content-center app-gate"
    data-startup=${kind}
  >
    <wa-card class="app-gate-card">
      <div class="wa-stack wa-gap-l">
        <img class="app-gate-mark" src=${screen.brandMark} alt="" />
        <h1 class="wa-heading-l" data-gate-heading tabindex="-1">${heading}</h1>
        ${body}
      </div>
    </wa-card>
    <div class="wa-cluster wa-gap-m app-site-links">${screen.siteLinks}</div>
  </main>`
}

/** Try again, for the two screens whose way forward is the API answering. */
function retry(screen: GateScreen): TemplateResult {
  return html`<wa-button
    data-gate-retry
    variant="brand"
    ?loading=${screen.retrying}
    @click=${screen.onRetry}
  >
    ${msg('Try again')}
  </wa-button>`
}

/** What the screen and the application's notice say when the API refuses sign-in for good. */
export function unavailableText(status: number): string {
  return msg(str`Sign-in isn't available on this server right now (error ${status}).`)
}

/**
 * The screen for a startup state that holds the application, or `undefined` for `open`, which
 * renders the application itself.
 */
export function renderStartupScreen(
  startup: Startup,
  screen: GateScreen,
): TemplateResult | undefined {
  switch (startup.kind) {
    case 'open':
      return undefined
    case 'deciding':
      // No spinner: the wait is one short request, and words in a status region say what is
      // happening to everybody, a screen reader included.
      return html`<main
        class="wa-stack wa-align-items-center wa-justify-content-center app-gate"
        data-startup="deciding"
      >
        <p role="status" class="app-empty">${msg('Checking sign-in…')}</p>
      </main>`
    case 'sign-in':
      return card(
        screen,
        'sign-in',
        msg('Sign in to Matter Manager'),
        startup.unavailable !== undefined
          ? // No Try again: the API refused for a reason a retry cannot fix, and a button that
            // can only fail again would send the person round a loop.
            html`<p data-sign-in-unavailable>${unavailableText(startup.unavailable)}</p>`
          : startup.busy
            ? html`<p>${msg('Sign-in is busy. Please try again in a moment.')}</p>
              ${retry(screen)}
              <output role="status" data-gate-status>${screen.notice}</output>`
            : html`<p>${msg('Your devices are kept with your account and stay on this device for use offline.')}</p>
              ${renderSignInPanel(screen.step, screen.notice, screen.online, screen.actions)}`,
      )
    case 'sign-in-once':
      return card(
        screen,
        'sign-in-once',
        msg('Sign in once while online to start'),
        html`<p>
            ${msg('Matter Manager could not reach its server. After the first sign-in it works offline on this device; until then it needs a connection.')}
          </p>
          ${retry(screen)}
          <output role="status" data-gate-status>${screen.notice}</output>`,
      )
  }
}
