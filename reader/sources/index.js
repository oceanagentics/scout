import {discoverBluesky,isBluesky} from './bluesky.js';
import {rssItems} from './rss.js';
import {webItems} from './web.js';
import {cbdRequest,prepareCBD} from './cbd.js';
import {discoverSearch} from './search.js';
import {scoutDay} from '../../shared/finding-dates.js';
export {isBluesky};
export async function discoverSource(tracker,options){
 if(tracker.search_query!=null)return discoverSearch(tracker,options);
 if(isBluesky(tracker.url))return {native:true,items:await discoverBluesky(tracker,options)};
 const requestURL=cbdRequest(tracker.url)??tracker.url;
 const source=await options.readUrl(requestURL,{lastSuccessfulCheck:tracker.discovery_checked_at,previousRequestURL:tracker.discovery_request_url,previousFingerprint:tracker.discovery_fingerprint});
 if(source.unchanged)return {native:false,unchanged:true,items:[],source};
 const prepared=cbdRequest(tracker.url)?prepareCBD(source,tracker.url):source;
 if(tracker.collector==='web_page')return {native:false,items:[{key:tracker.url,url:tracker.url,source_kind:'web',content:prepared}],source};
 const rss=prepared.media_type?.includes('xml')&&/<(?:rss|feed)\b/.test(prepared.content??'');
 const discovered=rss?{items:rssItems(prepared)}:await webItems(prepared,tracker.url,{...options,
  currentDate:scoutDay(new Date(options.through)),oldestDate:tracker.oldest_date});
 return {native:false,retainMissing:true,...discovered,source};
}
