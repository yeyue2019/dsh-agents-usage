                                                    
import { readTraeIdentity,                   } from './identity.js'
import { readTraeCachedModel } from './model-cache.js'
import { buildTraeRawChatRuntimeConfig,                               } from './raw-runtime-config.js'

                                        
                        
                                   
 

/** Resolve current desktop identity and safe cached model config for capability probing. */
export async function resolveTraeRawRuntime(store                     , modelName        )                                 {
  const credential = await store.resolve()
  const candidate = store.candidates().find(item => item.edition === credential.edition)
  if (candidate === undefined) throw new Error(`no Trae ${credential.edition} storage candidate for Raw Chat identity`)
  const identity = await readTraeIdentity(candidate)
  // The cache is read from the SAME candidate the credential came from:
  // `state.vscdb` is a sibling of that candidate's `storage.json`, so passing
  // the candidate is what keeps a multi-edition machine from reading another
  // installation's model map.
  const cached = credential.edition === 'cn'
    ? await readTraeCachedModel('solo_agent', modelName, credential.userId, { candidate }).catch(() => undefined)
    : undefined
  return {
    identity,
    runtime: buildTraeRawChatRuntimeConfig(modelName, cached, {
      passBackReasoning: true,
      nativeFunctionCall: cached?.customConfig?.['native_function_call'] === true,
      useV2Process: cached?.customConfig?.['use_v2_process'] === true,
    }),
  }
}
