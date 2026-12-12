                                                 
import { probeTraeRawChatCapability } from './raw-capability.js'
import { TraeRawCapabilityController } from './raw-capability-controller.js'
import { rawCapabilityFingerprint } from './raw-fingerprint.js'
import { rawCapabilityDiagnostic,                        } from './raw-diagnostic.js'
import { TraeGatedUpstreamClient } from './gated-upstream.js'
                                                                       
                                                       

                                        
                         
                          
                  
                 
                                                             
                                   
                   
 

                                 
                              
                                                                            
                                 
                    
 

/** Assemble the opt-in capability state and safe Raw→SOLO routing. */
export function createTraeRawGateway(options                       )                 {
  const fingerprint = () => rawCapabilityFingerprint(options)
  const controller = new TraeRawCapabilityController({ client: options.raw, enabled: options.enabled ?? false })
  const upstream = new TraeGatedUpstreamClient({ raw: options.raw, solo: options.solo, capability: () => controller.current(fingerprint()) })
  return {
    upstream,
    probe: signal => controller.probe(fingerprint(), signal),
    diagnostic: () => {
      const snapshot = controller.inspect()
      return rawCapabilityDiagnostic(controller.isEnabled(), snapshot.capability, snapshot.checkedAtMs)
    },
    invalidate: () => controller.invalidate(),
  }
}
