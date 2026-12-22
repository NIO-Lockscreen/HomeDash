// Read-only quota regression checks for the actual inline Home Dash code.
// Fake clock/network count client calls; no production Blob traffic.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map(m => m[1]);
for (const script of scripts) new Function(script);
const source = scripts.find(s => s.includes('function pollSyncVersion('));
const constants = names => names.map(name => {
  const match = source.match(new RegExp('^    const '+name+' = [^;]+;', 'm'));
  assert.ok(match, name); return match[0];
}).join('\n');
const fn = (name, next) => {
  const start = source.search(new RegExp('^    (async )?function '+name+'\\(', 'm'));
  const end = source.search(new RegExp('^    (async )?function '+next+'\\(', 'm'));
  assert.ok(start >= 0 && end > start, name); return source.slice(start,end);
};
const clock = { now: 100000000 };
const FakeDate = { now: () => clock.now };
const document = { hidden: false, visibilityState: 'visible', addEventListener() {} };
const window = { setInterval() {}, addEventListener() {} };
const state = {
  syncVersionUrl: 'https://test.invalid/events-version.json',
  syncVersionSeen: 'same', syncVersionPollActive:false,
  syncVersionLastPollAt:0,syncVersionBackoffUntil:0,syncVersionLastOkAt:0,
  staleReadBackoffUntil:0, staleRetryTimer:null,eventFetchActive:false,
};
let requests=0, fullReads=0, status=200, version='same';
const fetchJson = async () => ({response:{status,ok:status===200},data:{updatedAt:version}});
const events = new Function('Date','document','window','state','fetchJsonWithTimeout','fetchEvents','updateLocalQueueStatus','console', 
  constants(['SYNC_VERSION_POLL_MS','SYNC_VERSION_MIN_GAP_MS','SYNC_VERSION_TIMEOUT_MS','SYNC_VERSION_MISSING_BACKOFF_MS','SYNC_VERSION_ERROR_BACKOFF_MS','INTERACTION_FAILED_MARKER_REFRESH_GAP_MS'])+'\n'+
  fn('syncVersionHealthy','pollSyncVersion')+'\n'+fn('pollSyncVersion','startSyncVersionPolling')+'\nreturn {pollSyncVersion,SYNC_VERSION_POLL_MS};'
)(FakeDate,document,window,state,async()=>{requests++;return fetchJson()},async options=>{fullReads++; if(options.expectVersion)state.syncVersionSeen=options.expectVersion},()=>{}, {warn(){}});
assert.equal(events.SYNC_VERSION_POLL_MS,120000);
for(let t=0;t<86400000;t+=events.SYNC_VERSION_POLL_MS){
  clock.now+=events.SYNC_VERSION_POLL_MS; await events.pollSyncVersion('timer');
}
assert.equal(requests,720); assert.equal(fullReads,0);
version='changed'; await events.pollSyncVersion('timer');
assert.equal(fullReads,1);
for(let i=0;i<20;i++){clock.now+=1000; await events.pollSyncVersion('interaction')}
assert.equal(requests,721);
document.hidden=true; clock.now+=120000; await events.pollSyncVersion('timer'); 
assert.equal(requests,721); document.hidden=false;
status=404; await events.pollSyncVersion('timer'); let after=requests;
for(let i=0;i<10;i++){clock.now+=120000; await events.pollSyncVersion('timer')}
assert.equal(requests,after); assert.equal(fullReads,2);

const suggestionUi={items:[],loaded:false,authFailedPin:'',markerPolling:false,markerLastPollAt:0,markerBackoffUntil:0,pendingMarkerVersion:'',markerSeen:'',staleRetryAttempt:0,staleRetryTimer:null,fetching:false};
const pending=new Map();let nextId=0;let markerReads=0,listReads=0,markerStatus=404, listFresh=false;
const fakeSetTimeout=(cb,ms)=>{const id=++nextId;pending.set(id,{cb,ms});return id};
const fakeClearTimeout=id=>pending.delete(id);
const network=async url=>{
  if(url.startsWith('/api/suggestions')){listReads++;return {response:{status:200,ok:true},data:{suggestions:[],fresh:listFresh}}}
  markerReads++;return {response:{status:markerStatus,ok:markerStatus===200},data:{v:'v1'}}
};
const suggestions = new Function('Date','document','suggestionUi','getPin','fetchJsonWithTimeout','applySuggestionList','renderSuggestionsView','setTimeout','clearTimeout','suggestionsMarkerUrl','canReviewSuggestions','console',
  constants(['SUGG_MARKER_POLL_MS','SUGG_MARKER_MISSING_BACKOFF_MS','SUGG_MARKER_ERROR_BACKOFF_MS','SUGG_MARKER_MIN_GAP_MS','SUGG_FETCH_TIMEOUT_MS','SUGG_STALE_RETRY_DELAYS_MS'])+'\n'+
  fn('fetchSuggestions','pollSuggestionMarker')+'\n'+fn('pollSuggestionMarker','postSuggestions')+'\nreturn {pollSuggestionMarker,fetchSuggestions,SUGG_MARKER_POLL_MS};'
)(FakeDate,document,suggestionUi,()=> 'test',network,()=>{suggestionUi.loaded=true},()=>{},fakeSetTimeout,fakeClearTimeout,()=> 'https://test.invalid/suggestions-version.json',()=>true,{warn(){}});
assert.equal(suggestions.SUGG_MARKER_POLL_MS,600000);
for(let t=0;t<86400000;t+=suggestions.SUGG_MARKER_POLL_MS){
  clock.now+=suggestions.SUGG_MARKER_POLL_MS;await suggestions.pollSuggestionMarker('timer');
}
assert.equal(markerReads,48);assert.equal(listReads,0);
clock.now+=1; await suggestions.fetchSuggestions({force:true}); // explicit panel opens direct even if marker is in backoff
assert.equal(listReads,1);
while(pending.size){
  const [id,{cb,ms}]=pending.entries().next().value;
  pending.delete(id);clock.now+=ms;cb();for(let i=0;i<6;i++)await Promise.resolve();
  assert.ok(listReads<=4,'stale retries must be bounded');
}
assert.equal(listReads,4); assert.ok(suggestionUi.markerBackoffUntil>clock.now);
clock.now+=600001;markerStatus=200;listFresh=true;
await suggestions.pollSuggestionMarker('timer');
assert.equal(suggestionUi.markerSeen,'v1');assert.equal(listReads,5);
clock.now+=600000;await suggestions.pollSuggestionMarker('timer');assert.equal(listReads,5);
document.hidden=true;clock.now+=600000;const before=markerReads;await suggestions.pollSuggestionMarker('timer');assert.equal(markerReads,before);
console.log('PASS: unchanged marker 720/day instead of 2,880; no event document reads; hidden suppression; missing marker backoff; suggestions 48/day on 404 and max 4 stale list reads.');
