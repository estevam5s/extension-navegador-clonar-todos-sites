(function(){
  if(window.__vc_interceptor)return;
  window.__vc_interceptor=true;
  window.__vc_ms_buffers=[];
  window.__vc_net_videos={};

  var VIDEO_CT=/video\/|application\/vnd\.apple\.mpegurl|application\/dash\+xml/i;

  // ── MediaSource ──────────────────────────────────────────────────────────
  if(typeof SourceBuffer!=='undefined'){
    var _append=SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer=function(data){
      try{
        var u8=data instanceof ArrayBuffer?new Uint8Array(data):new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
        window.__vc_ms_buffers.push({data:Array.from(u8),mime:this.mimeType||'video/webm',ts:Date.now()});
      }catch(e){}
      return _append.call(this,data);
    };
  }

  // ── fetch ────────────────────────────────────────────────────────────────
  var _fetch=window.fetch;
  window.fetch=async function(){
    var res=await _fetch.apply(this,arguments);
    try{
      var ct=res.headers.get('content-type')||'';
      if(VIDEO_CT.test(ct)){
        var url=typeof arguments[0]==='string'?arguments[0]:(arguments[0]&&arguments[0].url)||'';
        var clone=res.clone();
        clone.arrayBuffer().then(function(buf){
          if(buf.byteLength<150*1024*1024)
            window.__vc_net_videos[url]={data:Array.from(new Uint8Array(buf)),contentType:ct,ts:Date.now()};
        }).catch(function(){});
      }
    }catch(e){}
    return res;
  };

  // ── XMLHttpRequest ───────────────────────────────────────────────────────
  var _open=XMLHttpRequest.prototype.open;
  var _send=XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open=function(m,url){
    this.__vc_url=url;
    return _open.apply(this,arguments);
  };
  XMLHttpRequest.prototype.send=function(){
    this.addEventListener('load',function(){
      try{
        var ct=this.getResponseHeader('content-type')||'';
        if(VIDEO_CT.test(ct)&&this.response instanceof ArrayBuffer){
          var url=this.__vc_url||'';
          if(this.response.byteLength<150*1024*1024)
            window.__vc_net_videos[url]={data:Array.from(new Uint8Array(this.response)),contentType:ct,ts:Date.now()};
        }
      }catch(e){}
    });
    return _send.apply(this,arguments);
  };

  console.log('[VC-Interceptor] installed');
})();
