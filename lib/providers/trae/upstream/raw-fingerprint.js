import { createHash } from 'node:crypto'
                                                 
                                                                       

/** Stable non-secret fingerprint for capability-cache invalidation. */
export function rawCapabilityFingerprint(input   
                  
                 
                                                             
                                   
 )         {
  const stable = JSON.stringify({
    endpoint: input.endpoint,
    edition: input.edition,
    appVersion: input.identity.appVersion ?? '',
    buildVersion: input.identity.buildVersion ?? '',
    runtime: input.runtime,
  })
  return createHash('sha256').update(stable).digest('hex')
}
