import { lstatSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  canonicalOpenAICodexCredentialFileFor, CHATGPT_SUBSCRIPTION_V1, deploymentRootOfAgentHome,
} from '../../../../../agent-provisioning/src/shared-codex.js'
import {
  installedArtifactMatches, INSTALLED_ARTIFACT_STAMP,
} from '../../../../../agent-provisioning/src/plugin-artifact.js'
import { requireFact } from './packet.js'

// The trusted Router selects the provisioned home and approved archive.
// No profile script, config overlay or caller-selected package is evaluated.
export function providerLocation(home, artifactSha256 = CHATGPT_SUBSCRIPTION_V1.artifactSha256) {
  requireFact(isAbsolute(home) && /^[a-f0-9]{64}$/.test(artifactSha256))
  const { plugin, pluginVersion, sourceCommit } = CHATGPT_SUBSCRIPTION_V1
  const profiles = join(home, 'profiles')
  const modules = join(profiles, 'node_modules')
  const root = join(modules, plugin)
  const manifest = join(root, 'package.json')
  const entry = join(root, 'lib/index.js')
  for (const dir of [modules, root, join(root, 'lib')]) {
    requireFact(lstatSync(dir).isDirectory())
  }
  for (const file of [manifest, entry, join(root, INSTALLED_ARTIFACT_STAMP)]) {
    requireFact(lstatSync(file).isFile())
  }
  const metadata = JSON.parse(readFileSync(manifest, 'utf8'))
  requireFact(metadata.name === plugin && metadata.version === pluginVersion && metadata.main === 'lib/index.js')
  requireFact(installedArtifactMatches(root, undefined, { version: 1, sourceCommit, artifactSha256 }))
  return {
    entry: pathToFileURL(entry).href,
    credentialFile: canonicalOpenAICodexCredentialFileFor(deploymentRootOfAgentHome(home)),
  }
}

export async function mountOfficial(ctx) {
  const { entry, credentialFile } = providerLocation(process.env.DSH_HOME, process.env.DSH_INQUIRY_CODEX_SHA256)
  // The installed profile can link to the ordinary DSH release. Resolve
  // the approved plugin's peers exclusively in this restricted generation.
  const base = pathToFileURL(join(process.env.DSH_HARNESS_ROOT, 'node_modules/.pnpm/inquiry.js')).href
  const prefix = new URL('./', entry).href
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(prefix) && /^@(deepseek-ai|earendil-works)\//.test(specifier)) {
        return next(specifier, { ...context, parentURL: base })
      }
      return next(specifier, context)
    },
  })
  const plugin = await import(entry)
  requireFact(plugin.name === 'llm-openai-codex')
  // The composite provider requires a web registry even on a text-only
  // route. Discard the auxiliary registration. No web service or tool exists.
  ctx.provide('web', Object.freeze({ registerSearchProvider() {} }))
  await ctx.plugin(plugin, {
    credentialFile, useWebSocketContextReuse: false, useNativeCompaction: false,
    modifyReadImage: false, shareImagegenWithOtherModels: false,
  })
  // Check the store's filename only. Only the native provider may authenticate.
  requireFact(ctx.get('openAICodex')?.credentials?.filename === credentialFile)
}
