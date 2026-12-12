import { createHash } from 'node:crypto'
                                                     

                                            
                       
                   
                     
 

/** Stable JSON hash candidate used by the native DTO's arg/args_hash fields. */
export function hashTraeRawChatArg(arg                  )         {
  return createHash('sha256').update(JSON.stringify(arg)).digest('hex')
}

/**
 * Evidence-bounded fusion envelope candidate. The native DTO exposes exactly
 * arg/args_hash/config_json, but the hash algorithm and config_json contents
 * remain candidates until a live response validates them.
 */
export function buildTraeFusionRawChatEnvelope(arg                  , config                         )                            {
  return {
    arg: structuredClone(arg),
    args_hash: hashTraeRawChatArg(arg),
    config_json: JSON.stringify(config),
  }
}
