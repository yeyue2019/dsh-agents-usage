export class TraeDelegatingUpstreamClient {
    delegate;
    constructor(delegate){
        this.delegate = delegate;
    }
    replace(delegate) {
        this.delegate = delegate;
    }
    chatStream(bodyJson, signal) {
        const bound = this.delegate;
        return bound.chatStream(bodyJson, signal);
    }
}
