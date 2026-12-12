import { normalizeUsageCache } from './usage-cache.js'
                           
                
              
             
                
 

/** Incremental SSE decoder supporting CRLF, chunk splits and multi-line data. */
export class SseDecoder {
          buffer = ''
          event                    
          id                    
          retry                    
          data           = []

  push(chunk        )             {
    this.buffer += chunk
    const events             = []
    while (true) {
      const match = /\r?\n/.exec(this.buffer)
      if (match === null || match.index === undefined) break
      const line = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      const emitted = this.consumeLine(line)
      if (emitted !== undefined) events.push(emitted)
    }
    return events
  }

  finish()             {
    const events             = []
    if (this.buffer !== '') {
      const emitted = this.consumeLine(this.buffer)
      this.buffer = ''
      if (emitted !== undefined) events.push(emitted)
    }
    const final = this.dispatch()
    if (final !== undefined) events.push(final)
    return events
  }

          consumeLine(line        )                       {
    if (line === '') return this.dispatch()
    if (line.startsWith(':')) return undefined
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.event = value
    else if (field === 'data') this.data.push(value)
    else if (field === 'id' && !value.includes('\0')) this.id = value
    else if (field === 'retry' && /^\d+$/.test(value)) this.retry = Number(value)
    return undefined
  }

          dispatch()                       {
    if (this.data.length === 0) {
      this.event = undefined
      this.retry = undefined
      return undefined
    }
    const result           = {
      ...this.event === undefined || this.event === '' ? {} : { event: this.event },
      data: this.data.join('\n'),
      ...this.id === undefined ? {} : { id: this.id },
      ...this.retry === undefined ? {} : { retry: this.retry },
    }
    this.event = undefined
    this.retry = undefined
    this.data = []
    return result
  }
}

                             
                                        
                                         
                                                                            
     
                 
                        
                         
                        
                            
       
                                                                  
                                                                          
                                                                          
                                                                           
                                                                             
                                                                    
                                                           
       
                            
                             
   
     
       
                                                                           
                                                                           
                                                
      
                                                                           
                                                                              
                                                                            
                                                                              
                                                                          
       
                      
       
                                                                            
                                                                                
                                                                      
       
                                   
                                                      
                     
                                                                                
                              
   
                                          
                                                      

export function decodeTraeEvent(event          )                  {
  if (event.data === '[DONE]') return { type: 'done', finishReason: 'stop' }
  let payload         
  try { payload = JSON.parse(event.data)            } catch { return { type: 'unknown', ...event.event === undefined ? {} : { event: event.event }, data: event.data } }
  const record = typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload                            : {}
  if (event.event === 'request_wait_in_queue') {
    return { type: 'queue', ...typeof record['position'] === 'number' ? { position: record['position'] } : {} }
  }
  if (event.event === 'progress_notice') return { type: 'progress', notice: payload }
  if (event.event === 'token_usage') {
    const normalized = normalizeUsageCache(record)
    const details = normalized['prompt_tokens_details']                                       
    return {
      type: 'usage',
      ...typeof record['prompt_tokens'] === 'number' ? { inputTokens: record['prompt_tokens'] } : {},
      ...typeof record['completion_tokens'] === 'number' ? { outputTokens: record['completion_tokens'] } : {},
      ...typeof record['total_tokens'] === 'number' ? { totalTokens: record['total_tokens'] } : {},
      ...typeof record['reasoning_tokens'] === 'number' ? { reasoningTokens: record['reasoning_tokens'] } : {},
      ...typeof details?.['cached_tokens'] === 'number' ? { cacheReadTokens: details['cached_tokens'] } : {},
      ...typeof details?.['cache_write_tokens'] === 'number' ? { cacheWriteTokens: details['cache_write_tokens'] } : {},
    }
  }
  if (event.event === 'metadata' || event.event === 'timing_cost') {
    // Both are pure diagnostics: they carry no answer text and no usage, so
    // they must not become `delta`/`usage`. Keeping them a distinct type lets
    // the bridge record the cache-pool fact without changing the wire shape.
    return {
      type: 'diagnostic',
      ...record['prompt_cache_pool_record'] === undefined ? {} : { promptCachePoolRecord: record['prompt_cache_pool_record'] },
      ...typeof record['name'] === 'string' ? { pipeline: record['name'] } : {},
      ...typeof record['provider_model_name'] === 'string' ? { providerModelName: record['provider_model_name'] } : {},
    }
  }
  if (event.event === 'done' || typeof record['finish_reason'] === 'string' && record['response'] === undefined) {
    return { type: 'done', finishReason: typeof record['finish_reason'] === 'string' ? record['finish_reason'] : 'stop' }
  }
  if (event.event === 'output' || record['response'] !== undefined || record['reasoning_content'] !== undefined) {
    return {
      type: 'delta',
      text: typeof record['response'] === 'string' ? record['response'] : '',
      ...typeof record['reasoning_content'] === 'string' ? { reasoning: record['reasoning_content'] } : {},
      ...record['tool_calls'] === undefined || record['tool_calls'] === null ? {} : { toolCalls: record['tool_calls'] },
    }
  }
  return { type: 'unknown', ...event.event === undefined ? {} : { event: event.event }, data: payload }
}
