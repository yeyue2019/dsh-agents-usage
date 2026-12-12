                                                                

                                    
              
               
               
                    
                    
            
          
               
            

                                    
                               
                      
                 
 

/** Project capability facts to a redacted, user-safe status. */
export function rawCapabilityDiagnostic(enabled         , capability                        , checkedAtMs         )                    {
  if (!enabled) return { state: 'disabled' }
  if (capability === undefined) return { state: 'unchecked' }
  if (capability.available) return { state: 'available', ...checkedAtMs === undefined ? {} : { checkedAtMs } }
  const state = capability.reason === 'protocol' ? 'protocol-gated' : capability.reason
  return { state, status: capability.status, ...checkedAtMs === undefined ? {} : { checkedAtMs } }
}
