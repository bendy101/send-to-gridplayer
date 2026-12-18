'use strict';
const path=require('path');
const fs=require('fs'),vm=require('vm'),assert=require('assert');
const bg=fs.readFileSync(path.join(__dirname,'..','background.js'),'utf8');
function extractFn(name){const re=new RegExp('function '+name+'\\([^{]*\\{');const m=re.exec(bg);assert(m,name);let i=m.index,d=0,st=false;for(;i<bg.length;i++){if(bg[i]==='{'){d++;st=true;}else if(bg[i]==='}'){d--;if(st&&d===0){i++;break;}}}return bg.slice(m.index,i);}
const y={self:{},URL};vm.createContext(y);vm.runInContext(fs.readFileSync(path.join(__dirname,'..','ytdlp-sites.js'),'utf8'),y);
const ctx={isHttpUrl:(u)=>!!u&&/^https?:/i.test(u),isYtdlpSupportedUrl:y.self.isYtdlpSupportedUrl,ensureYtdlpSites(){},URL,console};vm.createContext(ctx);
for (const c of ['CB_HOST','CB_NOT_ROOMS','SC_HOST','SC_NOT_ROOMS','X_HOST']) { const m=new RegExp('const '+c+' = [\\s\\S]*?;\\n').exec(bg); vm.runInContext(m[0],ctx); }
for (const f of ['chaturbateRoomFromUrl','stripchatRoomFromUrl','isChaturbateFamilyUrl','isStripchatFamilyUrl','isXHostUrl','xStatusUrl','isXTab','isXExternalLink','xTargetForClick','isYtdlpPassThrough','chooseOpenRoute','isMmcdnHost','isTokenUrl','chaturbateRoomFromUrl','stripchatRoomFromUrl','stripGpAll','looksLikeStream','typeFromUrl','pathOf','stripGpReferer']) vm.runInContext(extractFn(f),ctx);
const T='https://x.com/Real_MrGoode/status/2122664805974888742';
const cases=[
 [T,T],[T+'/video/1',T],['https://twitter.com/Real_MrGoode/status/2122664805974888742/photo/2',T],
 ['https://x.com/Real_MrGoode/status/2122664805974888742/analytics',T],['https://mobile.twitter.com/a/status/55?s=20',  'https://x.com/a/status/55'],
 ['https://x.com/i/status/77','https://x.com/i/status/77'],['https://x.com/i/web/status/77','https://x.com/i/status/77'],
 ['https://x.com/home',null],['https://x.com/Real_MrGoode',null],['https://video.twimg.com/amplify_video/1/vid/avc1/x.m4s',null],['https://example.com/a/status/1',null]];
for (const [u,w] of cases){assert.equal(ctx.xStatusUrl(u),w,u);console.log('ok  xStatusUrl',u,'->',w);}
assert(ctx.isYtdlpPassThrough(T)); assert(ctx.isYtdlpPassThrough(T+'/video/1'));
assert(ctx.isYtdlpPassThrough('https://www.youtube.com/watch?v=dQw4w9wgGcQ'));
assert(!ctx.isYtdlpPassThrough('https://x.com/home'));
console.log('ok  pass-through');
const M4S='https://video.twimg.com/amplify_video/2122664524704542720/vid/avc1/15000/18000/1280x720/40FVB3AxFGSCCsQa.m4s';
// status page, click just below the video, content script found the tweet
let r=ctx.xTargetForClick({tabUrl:T,pageUrl:T,tweetStatus:T,csLink:'https://x.com/Real_MrGoode'});
assert.equal(r.url,T); assert(r.resolvable);
// timeline: tweet under cursor wins over tab
r=ctx.xTargetForClick({tabUrl:'https://x.com/home',tweetStatus:'https://x.com/other/status/999/video/1'});
assert.equal(r.url,'https://x.com/other/status/999');
// timeline, nothing found: tab URL, not sniffed
r=ctx.xTargetForClick({tabUrl:'https://x.com/home'});
assert.equal(r.url,'https://x.com/home'); assert(r.siteOnly);
// right-clicked timestamp link, old content script (no tweetStatus)
r=ctx.xTargetForClick({tabUrl:'https://x.com/home',chromeLink:T});
assert.equal(r.url,T);
// explicit external link in a tweet: normal logic
assert.equal(ctx.xTargetForClick({tabUrl:T,chromeLink:'https://www.youtube.com/watch?v=dQw4w9wgGcQ',tweetStatus:T}),null);
// selection: normal logic
assert.equal(ctx.xTargetForClick({tabUrl:T,hadSelection:true,selectionUrl:'https://a.b/c'}),null);
// non-X tab untouched
assert.equal(ctx.xTargetForClick({tabUrl:'https://www.youtube.com/watch?v=x',tweetStatus:T}),null);
console.log('ok  xTargetForClick');
const route=ctx.chooseOpenRoute(T,{});
assert.equal(route.route,'ytdlp'); assert.equal(route.openUrl,T);
console.log('ok  route', JSON.stringify(route), 'm4s route was', ctx.chooseOpenRoute(M4S,{}).route);
