/**
 * Turn routing: which egress a single request may take.
 *
 * WHY THIS IS A SEPARATE MODULE
 *
 * Before this, the same question — "may this turn go through the official page?"
 * — was asked in three places that had to agree but were written independently:
 * the primary call in `streamChat`, the rescue that retries a risk challenge
 * through the page, and the fallback that drops out of task mode. They agreed
 * only by inspection. A turn the rules disqualified (a skill turn, an image
 * request, task mode) could still be rescued through a channel it was never
 * eligible for, and the only symptom was a confusing second failure.
 *
 * The reference implementation (`dsh-our-free-model`) solves the same problem by
 * keeping egress selection in one layer that the adapters consume. This module
 * is that layer: the decision is a pure function of the request, so it can be
 * tested without a socket and cannot drift between call sites.
 *
 * @module dsh-connect-doubao-plus/route
 */

/** The channel one attempt uses. */
                                      

/** Request facts the decision depends on — nothing else is consulted. */
                             
                                                   
                   
                                                                   
                            
                                                                         
                               
                                                                                  
                     
     
                                                                       
    
                                                                                 
                                                                                 
                                                                               
                                                                              
                                                                     
     
                      
                                                               
                        
 

/** One attempt in the ordered plan for a turn. */
                                 
                
                                                                                
                        
                                                     
                                                     
 

/**
 * Whether a turn may ever reach the official page.
 *
 * Task turns, skill turns and the image model keep their specialized channels.
 * Everything else can go through a real browser, which signs with the TLS/JS
 * fingerprint Node cannot imitate — measured 2026-11-26, the direct path was
 * refused while the same account answered normally through the page.
 */
export function pageEligible(facts            )          {
  if (facts.taskMode) return false
  if (facts.skill !== undefined) return false
  if (facts.modelKey === IMAGE_MODEL_ID) return false
  // Availability is a hard requirement: an unreachable page cannot answer, and
  // planning a rescue onto it turns one clear failure into two confusing ones.
  if (!facts.pageAvailable) return false
  return facts.forcedPage || facts.pageEnabled
}

/**
 * Imported, never re-typed.
 *
 * The first draft of this module hard-coded the model id, which disagreed with
 * the catalog and would have silently allowed a 生图 turn onto the page path.
 * The catalog is the single source of truth for model identity.
 */
import { DOUBAO_IMAGE_MODEL_ID as IMAGE_MODEL_ID } from './doubao-catalog.js'

/**
 * The egress the FIRST attempt uses.
 *
 * Kept separate from {@link planAttempts} because it is also the answer the shim
 * reports when describing where a turn went.
 */
export function primaryEgress(facts            )         {
  return pageEligible(facts) ? 'page' : 'direct'
}

/** A failure that a different egress could plausibly fix. */
                               
                                                                            
                        
                                                                               
                             
     
                                                                             
                                                                             
     
                      
 

/**
 * Plan the REMAINING attempts after a failure, in order.
 *
 * Returns an empty list when nothing else may be tried — which is the common
 * case: most failures are terminal, and a rescue is only safe while nothing was
 * shown to the user.
 *
 * The two rules that matter, both learned the hard way:
 *
 *   - A rescue must not replay a turn that already streamed text. Duplicated
 *     answers are worse than a clean failure.
 *   - A task turn whose runtime is missing falls back to PLAIN mode on the same
 *     channel before the page is considered. The runtime is attached by the
 *     desktop client, so dropping task mode is what actually unsticks it.
 */
export function planAttempts(
  facts            ,
  failure              ,
)                   {
  const attempts                   = []

  // A task turn that never reached its runtime may retry as plain chat only
  // while the client is still blank. Once prose OR reasoning escaped, a replay
  // would show two attempts at the same turn; a clean error is the safer result.
  if (facts.taskMode && failure.taskRuntimeMissing && !failure.emittedText) {
    attempts.push({ egress: 'direct', dropsTaskMode: true, reason: 'task-fallback' })
  }

  // Risk rescue through the page: only when nothing was shown, and only when the
  // page can actually answer. Planning it after a partial answer is the bug this
  // function exists to make impossible.
  if (failure.riskChallenge && !failure.emittedText) {
    const rescueFacts             = { ...facts, forcedPage: true }
    if (pageEligible(rescueFacts)) {
      attempts.push({ egress: 'page', dropsTaskMode: facts.taskMode, reason: 'risk-rescue' })
    }
  }

  return attempts
}
