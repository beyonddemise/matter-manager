/**
 * What the shell says when the open project holds data from a newer version of the application
 * (#373).
 *
 * This build may read such a project but must not write to it: a merge or an export over shapes
 * it does not know is how a setup code gets lost. The views have already removed their editing
 * controls (`projectIsEditable`); this says why, in the reader's terms, and offers the one thing
 * that helps. A warning, not an error: nothing is broken, and nothing is lost.
 *
 * @module
 */

import { msg } from '@lit/localize'
import { html, type TemplateResult } from 'lit'

/**
 * The notice, with its Update button.
 *
 * @param onUpdate takes the waiting update if there is one, and otherwise reloads, which fetches
 *   the newest deployed shell (it is served network-first)
 */
export function renderNewerSchemaNotice(onUpdate: () => void): TemplateResult {
  return html`
    <wa-callout variant="warning" data-newer-schema>
      <wa-icon slot="icon" name="triangle-exclamation"></wa-icon>
      <div class="wa-split wa-gap-m">
        <span>
          ${msg(
            'This project holds data from a newer version of Matter Manager. You can view it here, but to change it, update this app first, so nothing is lost.',
          )}
        </span>
        <wa-button data-update-for-schema size="s" @click=${onUpdate}>${msg('Update')}</wa-button>
      </div>
    </wa-callout>
  `
}
