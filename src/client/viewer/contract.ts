/**
 * Type-level contract of the embedded file viewer: the Cordis service that
 * holds the file-extension registry, the viewer factory with its two document
 * slots, and the viewer's locale namespace. Values stay package-private; the
 * renderer modules import this file for its augmentations only.
 */
import type {} from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SlotHookFactory } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-workspace-files/remote'
import type { WorkspaceFileParams } from '@deepseek-ai/dsh-api-workspace-files/client'
import type { ArtifactViewInjected, ArtifactViewInput } from './ArtifactView.tsx'
import type { ArtifactViewKey } from './locales.ts'
import type { DocumentPreviewRegistry } from './document/registry.ts'
import type { TextStore } from './store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** File-extension renderer registrations, independent from their keyed document bodies. */
    xlBuildFilePreviews: DocumentPreviewRegistry
  }
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightResourceParamsMap {
    /** File line navigation supported by the text preview. */
    file: WorkspaceFileParams
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Viewer progress, paging, change, control, edit-mode and failure lines. */
    xlBuildFileView: ArtifactViewKey
  }

  interface SlotFactoryMap {
    /** The embedded document viewer; one occurrence per opened file. */
    'xl-build.file-view': {
      scope: 'session'
      props: ArtifactViewInput
      inject: ArtifactViewInjected
      locale: 'xlBuildFileView'
      store: TextStore
      children: {
        'xl-build.file-view.document': { kind: 'keyed'; scope: 'session'; inject: { hooks: { tabInfo: SlotHookFactory<'xl-build.file-view.document', UseSidebarRightTabInfo> } } }
        'xl-build.file-view.document.action': { kind: 'keyed'; scope: 'session'; inject: { hooks: { tabInfo: SlotHookFactory<'xl-build.file-view.document.action', UseSidebarRightTabInfo> } } }
      }
    }
  }
}
