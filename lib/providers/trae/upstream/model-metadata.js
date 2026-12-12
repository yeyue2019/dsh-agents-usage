import { parseTraeActivityDiscount } from './promo.js'
                                                      
                                                         

                                          
              
              
 

                                          
                                  
                                     
 

                                      
            
              
                     
                        
                           
                           
                             
                                     
     
                                                                           
    
                                                                             
                                                                             
                                                                              
                                                                             
                                                            
                                                                              
                                                                  
                                                
     
                   
     
                                                                                 
                                                                             
     
                                         
 

                              
                
                        
                      
                    
                                 
                                   
                    
 

function finitePositive(value         )                     {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function record(value         )                                      {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value                           
    : undefined
}

function parseFeatures(value         )                                      {
  if (typeof value !== 'string' || value === '') return undefined
  try { return record(JSON.parse(value)           ) } catch { return undefined }
}

/**
 * Trae's wire effort name -> the DSH thinking level.
 *
 * The FORWARD half of the mapping; `WIRE_EFFORT_MAP` in `catalog.ts` is its
 * exact inverse. Both halves must name the same levels, or a level survives one
 * direction and vanishes in the other.
 *
 * `medium` and `max` are here because Trae's own client advertises them
 * (`reasoning_effort.{low,medium,high,extra_high,max}` in its i18n bundle) and
 * publishes the per-model list remotely — so the day upstream starts sending
 * either, the parser must not filter it away before anything can use it (issue
 * #60). Measured 2026-10-25 on a live CN credential, the published options were
 * only `light / high / extra_high`; these entries are therefore inert today and
 * ready tomorrow, not a claim that the levels are served now.
 *
 * An unknown name is deliberately ABSENT rather than defaulted: `parse` drops
 * it, and the reverse map drops it too, so an unrecognised level can never be
 * reported to the user or sent upstream under a name the vendor never said.
 */
const EFFORT_MAP                                                = {
  light: 'low',
  medium: 'medium',
  high: 'high',
  extra_high: 'xhigh',
  max: 'max',
}

/**
 * Parse only capabilities explicitly advertised by Trae's remote model API.
 *
 * @param groupFunction The `data.list[].function` of the group this raw row
 * was read from; attached verbatim so downstream can replay the model's own
 * function instead of the `llm_utils_chat` default (see
 * {@link TraeDiscoveredModel.function}).
 */
export function parseTraeRemoteModel(value         , groupFunction         )                                  {
  const raw = record(value)                                  
  if (raw === undefined || typeof raw.name !== 'string' || raw.name === '') return undefined
  const context = record(raw.context_window_tokens)
  const dev = finitePositive(context?.['dev'])
  const max = raw.max_mode === true ? finitePositive(context?.['max']) : undefined
  const features = parseFeatures(raw.features)
  const consumption = record(features?.['consumption_rate'])
  const consumptionData = record(consumption?.['data'])
  const creditMultiplier = consumption?.['enable'] === true ? finitePositive(consumptionData?.['rate']) : undefined
  const reasoningFeature = record(features?.['reasoning'])
  const reasoningSupported = reasoningFeature?.['enable'] === true
  // Upstream publishes the promotion rule as a sibling of `consumption_rate` in
  // the SAME features document this parser already walks, so reading it costs
  // no extra request and no extra response field.
  const activityDiscount = parseTraeActivityDiscount(features?.['activity_discount'])
  const reasoningConfig = record(raw.reasoning_effort_config)
  const rawOptions = Array.isArray(reasoningConfig?.['options']) ? reasoningConfig['options'] : []
  const supported = rawOptions.flatMap(option => {
    if (typeof option !== 'string') return []
    const effort = EFFORT_MAP[option]
    return effort === undefined ? [] : [effort]
  })
  const rawDefault = reasoningConfig?.['default_level']
  const mappedDefault = typeof rawDefault === 'string' ? EFFORT_MAP[rawDefault] : undefined
  const defaultEffort = mappedDefault !== undefined && supported.includes(mappedDefault) ? mappedDefault : undefined
  return {
    id: raw.name,
    name: typeof raw.display_name === 'string' && raw.display_name !== '' ? raw.display_name : raw.name,
    multimodal: raw.multimodal === true,
    ...dev === undefined ? {} : { contextWindow: dev },
    ...max === undefined ? {} : { maxContextWindow: max },
    ...creditMultiplier === undefined ? {} : { creditMultiplier },
    ...activityDiscount === undefined ? {} : { activityDiscount },
    reasoningSupported,
    ...supported.length === 0 ? {} : { reasoning: { supported, ...defaultEffort === undefined ? {} : { defaultEffort } } },
    ...groupFunction === undefined || groupFunction === '' ? {} : { function: groupFunction },
  }
}
