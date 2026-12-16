const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
  createProductSearchText,
  filterProducts,
  getSearchQueryDescriptor,
  getShowcaseProducts,
  canRenderBuyButton,
  getOrderActionState,
  getOrderLifecycleMeta,
  resolveBootView
} = require("../app-core.js");

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function savedAttributionHarness(api){
  const source=fs.readFileSync(path.resolve(__dirname,'../app.js'),'utf8');
  const start=source.indexOf('function syncSavedProductLike(productId, liked)'),end=source.indexOf('\nfunction ',start+1);
  const events=[],rollbacks=[],context=vm.createContext({currentUser:'buyer',currentSession:{sessionId:'session-one'},
    window:{WingaDataLayer:{likeProduct:api}},isAuthenticatedUser:()=>true,isProductSaved:()=>true,
    getGrowthRuntime:()=>({event:(...args)=>events.push(args),contentSaved:(...args)=>events.push(['content',...args])}),
    toggleSavedProduct:id=>rollbacks.push(id),captureClientError:()=>{}});
  vm.runInContext(source.slice(start,end),context);
  return {context,events,rollbacks,save:liked=>vm.runInContext(`syncSavedProductLike('content-one',${liked})`,context)};
}

test('save attribution follows canonical API confirmation and analytics failure cannot undo a saved product',async()=>{
  const f=savedAttributionHarness(async()=>({liked:true}));await f.save(true);
  assert.deepEqual(f.events,[['shared_product_saved','content-one'],['content','content-one']]);
  f.context.getGrowthRuntime=()=>({event:()=>{throw Error('analytics down');}});await f.save(true);assert.deepEqual(f.rollbacks,[]);
  for(const [liked,result]of [[true,{liked:false}],[true,{}],[false,{liked:false}]]){
    const missing=savedAttributionHarness(async()=>result);await missing.save(liked);assert.deepEqual(missing.events,[]);
  }
});

test('late save success or failure cannot attribute or roll back another account/session',async()=>{
 for(const change of [f=>{f.context.currentUser='other';},f=>{f.context.currentSession={sessionId:'session-two'};}]){
  for(const fails of [false,true]){let resolve,reject;const f=savedAttributionHarness(()=>new Promise((a,b)=>{resolve=a;reject=b;}));
    const pending=f.save(true);change(f);if(fails)reject(Error('old request failed'));else resolve({liked:true});await pending;
    assert.deepEqual(f.events,[]);assert.deepEqual(f.rollbacks,[]);
  }
 }
});

test('late creator reads cannot replace a newer deep link or a changed session',async()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../app.js'),'utf8');
 const start=source.indexOf('async function openCanonicalContentDestination(target)'),end=source.indexOf('\n}',start)+2;
 const pending=new Map(),opened=[],context=vm.createContext({canonicalContentNavigation:0,canonicalContentUi:null,
   currentUser:'buyer',currentSession:{sessionId:'one'},
   window:{location:{pathname:'/reel/first'},WingaDataLayer:{loadSharedProduct:id=>new Promise(r=>pending.set(id,r))}},
   refreshProductsFromStore(){},openProductDetailModal:id=>opened.push(id),getGrowthRuntime:()=>({contentVisible(){}}),showInAppNotification(){},translateUi:(_k,_a,f)=>f});
 vm.runInContext(source.slice(start,end),context);
 const first=vm.runInContext("openCanonicalContentDestination({type:'REEL',id:'first',path:'/reel/first'})",context);
 context.window.location.pathname='/reel/second';const second=vm.runInContext("openCanonicalContentDestination({type:'REEL',id:'second',path:'/reel/second'})",context);
 const product=id=>({id,category:'reels',images:['/safe.webp']});pending.get('second')(product('second'));await second;
 pending.get('first')(product('first'));await first;assert.deepEqual(opened,['second']);
 const stale=vm.runInContext("openCanonicalContentDestination({type:'REEL',id:'second',path:'/reel/second'})",context);
 context.currentSession={sessionId:'two'};pending.get('second')(product('second'));await stale;assert.deepEqual(opened,['second']);
});

test('late product auth return respects new Search/navigation/session context and still opens an unchanged destination',async()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../app.js'),'utf8');
 const start=source.indexOf('  if (intent.productId) {',source.indexOf('async function resumePendingGuestIntentContext()'));
 const end=source.indexOf("\n  if(intent.type==='notify-restock')",start);
 for(const change of [null,c=>{c.searchInput.value='new search';},c=>{c.window.location.href='https://winga.test/profile/other';},c=>{c.currentView='profile';},c=>{c.currentSession={sessionId:'changed'};}]){
  let complete;const opened=[],context=vm.createContext({currentUser:'buyer',currentSession:{sessionId:'initial'},currentView:'home',searchInput:{value:''},
    window:{location:{href:'https://winga.test/product/shared'},WingaDataLayer:{loadSharedProduct:()=>new Promise(r=>{complete=r;})}},
    refreshProductsFromStore(){},getProductById:()=>({id:'shared'}),setCurrentViewState(){},openProductDetailModal:id=>opened.push(id)});
  vm.runInContext(`async function fixtureReturn(){const intent={productId:'shared'};${source.slice(start,end)}}`,context);
  const pending=vm.runInContext('fixtureReturn()',context);if(change)change(context);complete({id:'shared'});await pending;
  assert.deepEqual(opened,change?[]:['shared']);
 }
});

function demandNotificationHarness(readProduct,markRead){
  const source=fs.readFileSync(path.resolve(__dirname,'../app.js'),'utf8');
  const start=source.indexOf('async function handleNotificationOpen(notificationId)'),end=source.indexOf('\nfunction ',start);
  assert.ok(start>=0&&end>start);
  const opened=[],notices=[],context=vm.createContext({currentUser:'fixture-owner',currentSession:{sessionId:'fixture-session'},
    currentNotifications:[{id:'demand-fixture',type:'demand',messageId:'fixture-product'}],
    window:{WingaDataLayer:{loadSharedProduct:readProduct,markNotificationRead:markRead}},
    refreshProductsFromStore(){},openProductDetailModal:id=>opened.push(id),showInAppNotification:notice=>notices.push(notice),
    translateUi:(_key,_args,fallback)=>fallback,refreshNotificationsState:async()=>{},getProductById:()=>null});
  vm.runInContext(source.slice(start,end),context);
  return {context,opened,notices,open:()=>vm.runInContext("handleNotificationOpen('demand-fixture')",context)};
}

test('demand product opens immediately despite failed or hanging notification acknowledgement',async()=>{
  for(const markRead of [async()=>{throw new Error('fixture_read_ack_down');},()=>new Promise(()=>{})]){
    const f=demandNotificationHarness(async()=>({id:'fixture-product'}),markRead);
    assert.equal(await f.open(),true);assert.deepEqual(f.opened,['fixture-product']);
    await new Promise(resolve=>setImmediate(resolve));
  }
});

test('late demand notification reads cannot open products after an account or session change',async()=>{
  for(const change of [f=>{f.context.currentUser='another-owner';},f=>{f.context.currentSession={sessionId:'new-session'};}]){
    let complete,marks=0;const f=demandNotificationHarness(()=>new Promise(resolve=>{complete=resolve;}),async()=>{marks++;});
    const pending=f.open();change(f);complete({id:'fixture-product'});
    assert.equal(await pending,false);assert.deepEqual(f.opened,[]);assert.equal(marks,0);
  }
});

test('restock request confirmation requires a canonical goal and leaves an unconfirmed request retryable',async()=>{
  const source=fs.readFileSync(path.resolve(__dirname,'../src/product-detail/controller.js'),'utf8');
  const start=source.indexOf('modal.querySelectorAll("[data-demand-action]")'),end=source.indexOf('\n      bindInlineProductActions',start);
  assert.ok(start>=0&&end>start);
  for(const [result,expected] of [[{ok:true,commerceGoal:{goalId:'fixture-goal',status:'looking'}},'success'],[{ok:true,commerceGoal:null},'warning'],[{ok:false},'error']]){
    let click;const notices=[],classes=new Set(),button={dataset:{demandAction:'notify_when_available'},disabled:false,
      classList:{add:name=>classes.add(name),remove:name=>classes.delete(name)},addEventListener:(_name,fn)=>{click=fn;}};
    const context=vm.createContext({modal:{querySelectorAll:()=>[button]},product:{id:'fixture-product',uploadedBy:'fixture-seller'},
      window:{WINGA_CONFIG:{growthDemandResolution:true}},t:(_key,fallback)=>fallback,
      deps:{getCurrentUser:()=> 'fixture-owner',dataLayer:{recordDemand:async()=>result},showInAppNotification:notice=>notices.push(notice)}});
    vm.runInContext(source.slice(start,end),context);await click();
    assert.equal(notices.at(-1).variant,expected);
    assert.equal(button.disabled,expected==='success');
    if(expected==='success')assert.equal(notices.at(-1).title,'Restock request saved');
    else assert.notEqual(notices.at(-1).title,'Restock request saved');
  }
});

test("frontend deployment preserves dashboard variables", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname,"../package.json"),"utf8"));
  const entry = /^node (scripts\/[a-z-]+\.js)$/.exec(manifest.scripts['deploy:worker:frontend']);
  assert.ok(entry, 'Frontend deployment uses a repository command');
  const {deployFrontend} = require(path.resolve(__dirname, '..', entry[1]));
  let deployed = false;
  assert.equal(await deployFrontend({build: () => ({status: 0}), readVersion: () => '20261012232922',
    deploy: async args => {deployed = true; assert.ok(args.includes('--keep-vars')); return 0;}}), 0);
  assert.equal(deployed, true);
});

test("home feed reserves stable media and deferred section geometry", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const gallerySource = fs.readFileSync(path.join(root, "src", "marketplace", "gallery.js"), "utf8");

  assert.match(buildSource, /"src\/marketplace\/gallery\.js"/);
  assert.match(gallerySource, /window\.WingaModules\.marketplace\.createGalleryModule = createGalleryModule;/);
  assert.match(gallerySource, /const stableFrameRatio = getStableFeedMediaRatioFromItems\(product, images, videoItems, usesFeedMediaFit, initialImageIndex\);/);
  assert.match(gallerySource, /if \(images\.length > 0\) \{/);
  assert.match(gallerySource, /function getBoundedImageAspectRatio\(product, index = 0\)/);
  assert.match(gallerySource, /data-feed-gallery-image-ratio=/);
  assert.match(gallerySource, /data-feed-gallery-primary-slide=/);
  assert.match(gallerySource, /const ratioValue = stableRatio \|\| "4 \/ 5";/);
  assert.match(gallerySource, /const syncStableFeedAspectRatio = \(\) => \{/);
  assert.match(gallerySource, /imageRatio = naturalWidth > 0 && naturalHeight > 0 \? naturalWidth \/ naturalHeight : 0;/);
  assert.match(gallerySource, /authorityImage\.addEventListener\("load", \(\) => \{/);
  assert.match(gallerySource, /authorityImage\.addEventListener\("load", \(\) => \{\s+syncAspectRatio\(\);\s+syncStableFeedAspectRatio\(\);/);
  assert.match(gallerySource, /if \(authorityImage\.complete[\s\S]*syncAspectRatio\(\);\s+syncStableFeedAspectRatio\(\);/);
  assert.match(gallerySource, /initSyncTimer = window\.setTimeout\(\(\) => \{[\s\S]*syncAspectRatio\(\);\s+syncStableFeedAspectRatio\(\);\s+lastTrackedIndex = syncBadge\(\);/);
  assert.doesNotMatch(gallerySource, /feedGalleryActiveRatio/);
  assert.match(appSource, /window\.WingaModules\?\.marketplace\?\.createGalleryModule/);
  assert.match(appSource, /window\.requestAnimationFrame\(\(\) => \{\s+try \{\s+onChunk\?\.\(chunk\);/);
  assert.match(styleSource, /#products-container > \.product-card > \.product-card-media,\s*#products-container > \.seller-product-card > \.seller-product-card-media\{\s+aspect-ratio:var\(--fit-media-aspect-ratio, 4 \/ 5\) !important;/);
  assert.match(styleSource, /\.feed-skeleton-card\{[\s\S]*contain:layout paint;[\s\S]*content-visibility:auto;[\s\S]*contain-intrinsic-size:0 620px;/);
  assert.match(styleSource, /\.feed-skeleton-media\{[\s\S]*aspect-ratio:4\/5;[\s\S]*height:auto;/);
  assert.match(styleSource, /#products-container > \.product-card,[\s\S]*#products-container > \.seller-product-card,[\s\S]*#products-container > \.feed-skeleton-card\{[\s\S]*contain-intrinsic-size:0 620px;/);
  assert.match(styleSource, /#products-container\[data-layout-mode\] > \.product-card,[\s\S]*#products-container\[data-layout-mode\] > \.seller-product-card,[\s\S]*#products-container\[data-layout-mode\] > \.feed-skeleton-card\{[\s\S]*padding:0;[\s\S]*border-radius:0;/);
  assert.match(styleSource, /#products-container > \.showcase-inline-pending\{\s+min-height:560px;/);
  assert.match(styleSource, /contain-intrinsic-size:0 560px;/);
  assert.match(appSource, /container\.style\.setProperty\("--winga-viewport-width", `\$\{usableViewportWidth\}px`\);/);
  assert.match(appSource, /function handleWindowResize\(\) \{\s+refreshCachedViewportWidth\(\);\s+toggleHeaderUserMenu\(false\);\s+applyFeedLayoutMode\(productsContainer\);/);
  assert.match(styleSource, /#products-container\[data-layout-mode\]\{[\s\S]*left:50%;[\s\S]*transform:translateX\(-50%\);[\s\S]*width:var\(--winga-viewport-width, 100vw\);/);
  assert.match(styleSource, /#products-container\[data-layout-mode\]\s*>\s*\.product-card,[\s\S]*width:100%;/);
  assert.match(styleSource, /#top-bar\{[\s\S]*box-sizing:border-box;[\s\S]*width:var\(--winga-viewport-width, 100%\);/);
  assert.match(styleSource, /#products-container\[data-layout-mode\] > \.showcase-inline,[\s\S]*width:100%;[\s\S]*margin-left:0;/);
  assert.match(styleSource, /html,\s*body\{\s*scrollbar-width:none;\s*-ms-overflow-style:none;/);
  assert.match(styleSource, /html::\-webkit-scrollbar,\s*body::\-webkit-scrollbar\{[\s\S]*width:0;[\s\S]*display:none;/);
  assert.doesNotMatch(styleSource, /@media \(max-width:780px\)\{[\s\S]*html,\s*body\{[^}]*overflow-y:hidden;/);
  assert.doesNotMatch(styleSource, /body\[data-layout-mode="standalone-mobile"\] #market-showcase,\s*body\[data-layout-mode="standalone-mobile"\] #products-container/);
  assert.match(styleSource, /body\[data-layout-mode="standalone-mobile"\] #products-container\[data-layout-mode="standalone-mobile"\]\{[\s\S]*width:var\(--winga-viewport-width, 100dvw\);[\s\S]*transform:translateX\(-50%\);/);
  assert.match(styleSource, /#products-container \.progressive-image-shell \.progressive-image-full\{[\s\S]*object-fit:contain !important;/);
  assert.match(styleSource, /#products-container \.feed-gallery-carousel-track\{[\s\S]*overflow-x:auto !important;[\s\S]*scroll-snap-type:x mandatory !important;[\s\S]*scroll-behavior:auto !important;/);
  assert.match(styleSource, /#products-container \.feed-gallery-carousel-track \.feed-gallery-tile,[\s\S]*#products-container \.feed-gallery-carousel-track \.progressive-image-full\{[\s\S]*touch-action:pan-x pan-y !important;/);
  assert.match(styleSource, /data-feed-gallery-surface="feed"\]\[data-fit-mode="contain"\][\s\S]*data-feed-gallery-primary-slide="false"\][\s\S]*\.progressive-image-full\.feed-gallery-image-social\{[\s\S]*top:50% !important;[\s\S]*width:100% !important;[\s\S]*height:auto !important;[\s\S]*transform:translateY\(-50%\) translateZ\(0\) !important;/);
  const marketplaceUiSource = fs.readFileSync(path.join(root, "src", "marketplace", "ui.js"), "utf8");
  assert.match(marketplaceUiSource, /\? safeImages\.slice\(\)/);
  assert.doesNotMatch(marketplaceUiSource, /safeImages\.slice\(0,\s*FEED_GALLERY_IMAGE_LIMIT\)/);
  assert.match(styleSource, /\.product-detail-media,[\s\S]*\.profile-product-stage\{[\s\S]*width:100% !important;[\s\S]*padding-left:0 !important;/);
  assert.match(styleSource, /\.product-card-media img,[\s\S]*\.feed-gallery-preview img\{[\s\S]*width:100% !important;/);
  assert.doesNotMatch(marketplaceUiSource, /shouldUseMobileEndlessHomeFeed && typeof deps\.createContinuousDiscoveryAnchorElement/);
  assert.match(marketplaceUiSource, /if \(typeof deps\.createContinuousDiscoveryAnchorElement === "function"\)/);
  assert.match(appSource, /window\.setTimeout\(\(\) => \{\s+if \(\s+anchor\.isConnected\s+&& currentView === "home"[\s\S]*hydrateContinuousDiscoveryAnchor\(anchor\);/);
  assert.match(appSource, /async function runContinuousDiscoveryHydrationCycle\(anchor\)/);
  assert.match(appSource, /captureClientError\("home_continuous_hydration_failed"/);
  assert.match(appSource, /return new Promise\(\(resolve, reject\) => \{/);
  assert.match(appSource, /anchor\.before\(fragment\);[\s\S]*catch \(error\) \{\s+reject\(error\);/);
  assert.match(appSource, /const HOME_INFINITE_BACKGROUND_RUNWAY_TARGET_PRODUCTS = 24;/);
  assert.match(appSource, /function ensureHomeBackgroundRunway\(options = \{\}\) \{/);
  assert.match(appSource, /scheduleHomeBackgroundRunwayWarmup\(anchor,[\s\S]*reason: "boot_background_runway"/);
  assert.match(appSource, /afterNextPaint\(\(\) => \{\s+scheduleIdleBackgroundWork\(\(\) => refreshCategoryUI\(\), 80\);/);
  assert.match(appSource, /function shouldDeferHomeFeedRankingForFirstPaint\(\) \{[\s\S]*document\.body\?\.classList\?\.contains\("app-booting"\)[\s\S]*!hasActiveMarketplaceBootFilters\(\)/);
  assert.match(appSource, /if \(shouldDeferHomeFeedRankingForFirstPaint\(\)\) \{\s+schedulePostPaintHomeFeedRankingUpgrade\("boot_home_feed_ranking_upgrade"\);\s+return sortProductsNewestFirst\(visibleList\);/);
  assert.match(appSource, /renderCurrentView\(\{\s+reason,\s+force: true,\s+allowBootHomeFeedRanking: true\s+\}\);/);
  assert.match(appSource, /const allowQueuedBootRanking = Boolean\(uiRuntimeState\.pendingRenderAllowsBootHomeFeedRanking\);[\s\S]*allowBootHomeFeedRanking: allowQueuedBootRanking/);
  assert.match(appSource, /schedulePostPaintHomeFeedRankingUpgrade\("boot_initial_render_upgrade"\);/);
  assert.match(appSource, /function refreshPublicEntryChrome\(options = \{\}\) \{[\s\S]*const deferHeavyChrome = Boolean\(options\?\.deferHeavyChrome\);[\s\S]*schedulePostPaintPublicChromeRefresh\(\);[\s\S]*return;[\s\S]*renderHeaderUserMenu\(\);/);
  assert.match(appSource, /function showInstantBootFeedSnapshot[\s\S]*refreshPublicEntryChrome\(\{ deferHeavyChrome: true \}\);/);
  assert.match(appSource, /const hasVisibleFeedCards = Boolean\(\s+productsContainer\?\.querySelector\("\.product-card\[data-open-product\], \.seller-product-card\[data-open-product\]"\)\s+\);[\s\S]*if \(hasVisibleFeedCards\) \{/);
  assert.doesNotMatch(appSource, /const hasVisibleFeedShell = Boolean\([\s\S]*data-feed-skeleton-card[\s\S]*\);\s+if \(hasVisibleFeedShell\)/);
  assert.match(appSource, /async function bootApp[\s\S]*initializePwaInstallExperience\(\);\s+refreshPublicEntryChrome\(\{ deferHeavyChrome: true \}\);/);
  assert.match(appSource, /function scheduleBootPostPaintIdleWork\(lifecycleEpoch, callback, timeout = 700\) \{[\s\S]*afterNextPaint\(\(\) => \{[\s\S]*scheduleIdleBackgroundWork/);
  assert.match(appSource, /scheduleBootPostPaintIdleWork\(lifecycleEpoch, \(\) => syncNotificationPermissionStateFromBrowser\(\), 800\);/);
  assert.match(appSource, /scheduleBootAppSettingsLoad\(lifecycleEpoch\);[\s\S]*scheduleBootStartupHydration\(lifecycleEpoch\);/);
  assert.match(appSource, /function scheduleBootStartupHydration\(lifecycleEpoch\) \{[\s\S]*afterNextPaint\(\(\) => \{[\s\S]*window\.WingaDataLayer\.hydrateStartupData\(\)\.catch/);
  assert.doesNotMatch(appSource, /const appSettings = await appSettingsPromise/);
  assert.match(appSource, /function scheduleSkeletonOnlyFeedRecovery\(reason = "boot_skeleton_only_recovery", delayMs = 900\) \{[\s\S]*productsContainer\?\.querySelector\("\[data-feed-skeleton-card='true'\]"\)[\s\S]*renderCurrentView\(\{ reason, force: true \}\);/);
  assert.match(appSource, /scheduleSkeletonOnlyFeedRecovery\(`\$\{reason\}_skeleton_recovery`, 900\);[\s\S]*scheduleSkeletonOnlyFeedRecovery\(`\$\{reason\}_skeleton_recovery_late`, 2200\);/);
  assert.match(appSource, /const HOME_INFINITE_BOOT_RUNWAY_GRACE_MS = 5000;/);
  assert.match(appSource, /autoRunwayReadyAt = Number\(options\.autoRunwayReadyAt \|\| 0\) \|\| \(Date\.now\(\) \+ HOME_INFINITE_BOOT_RUNWAY_GRACE_MS\)/);
  assert.match(appSource, /function markHomeContinuationUserIntent\(\) \{[\s\S]*homeContinuousDiscoveryRuntime\.userContinuationIntentAt = Date\.now\(\);/);
  assert.match(appSource, /Date\.now\(\) < Number\(homeContinuousDiscoveryRuntime\.autoRunwayReadyAt \|\| 0\)/);
  assert.match(appSource, /!Number\(homeContinuousDiscoveryRuntime\.userContinuationIntentAt \|\| 0\)/);
  assert.match(appSource, /if \(homeContinuousDiscoveryRuntime\.backendRefreshPromise\) \{[\s\S]*if \(force\) \{[\s\S]*homeContinuousDiscoveryRuntime\.loadMoreAbortController\?\.abort\?\.\(\);[\s\S]*stalePromise\.catch\(\(\) => false\);/);
  assert.match(appSource, /if \(force\) \{[\s\S]*homeContinuousDiscoveryRuntime\.loadMoreAbortController\?\.abort\?\.\(\);[\s\S]*homeContinuousDiscoveryRuntime\.isLoadingMore = false;/);
  assert.match(appSource, /function isAbortedHomeFeedLoad\(error, signal = null\) \{[\s\S]*const status = Number\(error\?\.status \|\| 0\);[\s\S]*if \(status > 0\) \{[\s\S]*return false;/);
  assert.match(appSource, /const previousErrorWasRetryableHttp = Number\(lastError\?\.status \|\| 0\) >= 500;/);
  assert.match(appSource, /const currentErrorWasRetryableHttp = Number\(error\?\.status \|\| 0\) >= 500;/);
  assert.match(appSource, /await waitForHomeFeedRetry\(delayMs, currentErrorWasRetryableHttp \? null : signal\);/);
  assert.match(appSource, /const getLoadMoreRequestSignal = \(\) => \(abortController\?\.signal\?\.aborted \? undefined : abortController\?\.signal\);/);
  assert.match(appSource, /const committedCount = Number\(page\?\.appendedCount \|\| committedProducts\.length \|\| 0\);[\s\S]*if \(committedCount <= 0\) \{[\s\S]*return false;/);
  assert.match(appSource, /refreshPublicEntryChrome\(\{ deferHeavyChrome: true \}\);[\s\S]*const bootTargetView = getBootTargetView/);
  assert.match(appSource, /scheduleBootPostPaintIdleWork\(lifecycleEpoch, \(\) => startMemoryMonitoring\(\), 1600\);/);
  assert.match(appSource, /if \(typeof IntersectionObserver !== "undefined"\) \{[\s\S]*const observer = ensureMarketplaceScrollImageObserver\(\);[\s\S]*images\.slice\(0, limit\)\.forEach/);
  assert.match(appSource, /const hasIntersectionObserver = typeof IntersectionObserver !== "undefined";[\s\S]*if \(hasIntersectionObserver\) \{[\s\S]*observer\?\.observe\?\.\(image\);[\s\S]*return;/);
  assert.match(appSource, /const viewportCandidates = images\s+\.map\(\(image\) => \{[\s\S]*const rect = image\.getBoundingClientRect\(\);[\s\S]*\.filter\(\(item\) => item\.isInViewport \|\| item\.isWithinLandingZone\)[\s\S]*\.slice\(0, limit\);/);
  assert.match(appSource, /viewportCandidates\.forEach\(\(\{ image, isInViewport \}, activatedCount\) => \{[\s\S]*image\.setAttribute\("loading", "eager"\);[\s\S]*activateMarketplaceScrollImage\(image,/);
  const viewportActivationSource = appSource.slice(
    appSource.indexOf("function activateViewportReadyFeedImages"),
    appSource.indexOf("function scheduleViewportReadyFeedSweep")
  );
  const observerPathIndex = viewportActivationSource.indexOf('if (typeof IntersectionObserver !== "undefined")');
  const firstViewportRectIndex = viewportActivationSource.indexOf("getBoundingClientRect()");
  assert.ok(observerPathIndex > -1 && firstViewportRectIndex > observerPathIndex, "viewport image activation must prefer IntersectionObserver before geometry fallback");
  const fallbackSource = viewportActivationSource.slice(firstViewportRectIndex);
  const candidateReadEndIndex = fallbackSource.indexOf(".slice(0, limit);");
  const firstWriteIndex = fallbackSource.indexOf("image.setAttribute(\"loading\", \"eager\")");
  assert.ok(candidateReadEndIndex > -1 && firstWriteIndex > candidateReadEndIndex, "viewport image activation must finish layout reads before DOM writes");
  const bindImagesSource = appSource.slice(
    appSource.indexOf("function bindMarketplaceScrollImages"),
    appSource.indexOf("function bindProductMenus")
  );
  const bindObserverIndex = bindImagesSource.indexOf("if (hasIntersectionObserver)");
  const bindRectIndex = bindImagesSource.indexOf("getBoundingClientRect()");
  assert.ok(bindObserverIndex > -1 && bindRectIndex > bindObserverIndex, "marketplace image binding must observe before falling back to geometry polling");
});

test("marketplace gallery module preserves feed carousel markup contract", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "gallery.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } }
  });
  vm.runInContext(source, context);
  const preloaded = [];
  const gallery = context.window.WingaModules.marketplace.createGalleryModule({
    getRenderableMarketplaceImages: (product) => Array.isArray(product?.images) ? product.images : [],
    getImageFallbackDataUri: (label) => `fallback-${label}`,
    isVariantFeedEntry: (product) => product?.feedEntryType === "variant",
    normalizeProductFitMode: (value) => String(value || "").toLowerCase() === "contain" ? "contain" : "cover",
    getProductFitMode: (product) => product.fitMode || "cover",
    preloadImageSource: (src, options) => preloaded.push({ src, options }),
    sanitizeImageSource: (value, fallback = "") => String(value || fallback || "").replace(/^/, "/"),
    escapeHtml: (value) => String(value || "").replace(/"/g, "&quot;"),
    createProgressiveImage: ({ src, alt, className, fitMode, attributes }) => ({
      outerHTML: `<img src="${src}" alt="${alt}" class="${className}" data-fit-mode="${fitMode}" loading="${attributes.loading}" fetchpriority="${attributes.fetchpriority}" data-feed-gallery-primary="${attributes["data-feed-gallery-primary"] || ""}" data-direct-visibility="${attributes["data-direct-visibility"] || ""}">`
    })
  });

  const html = gallery.renderFeedGalleryMarkup({
    name: "Shirt",
    images: ["white.jpg", "black.jpg"],
    imageAspectRatios: [0.8, 0.7],
    feedEntryType: "variant",
    visibleImageIndex: 1
  }, "feed", {
    preload: true,
    priorityCount: 1
  });

  assert.equal(preloaded.length, 1);
  assert.match(html, /data-feed-gallery-carousel="true"/);
  assert.match(html, /data-feed-gallery-current="2"/);
  assert.match(html, /data-feed-gallery-initial-index="1"/);
  assert.match(html, /data-feed-gallery-stable-ratio="0\.7"/);
  assert.match(html, /data-feed-gallery-image-ratio="0\.8"/);
  assert.match(html, /data-feed-gallery-image-ratio="0\.7"/);
  assert.match(html, /data-fit-mode="contain"/);
  assert.match(html, /data-direct-visibility="true"/);
  assert.match(html, /fetchpriority="high"/);
  assert.match(html, /progressive-image-shell[^"]*is-loaded/);
  assert.doesNotMatch(source, /createProgressiveImage\([\s\S]*?\)\.outerHTML/);
  assert.match(source, /function bindFeedGalleryInteractions\(scope = document\)/);
  assert.match(source, /track\.addEventListener\("pointerdown"/);
  assert.doesNotMatch(source, /event\.pointerType === "touch"\)\s*\{\s*return;/);
  assert.match(source, /track\.scrollLeft = pointerStartScrollLeft - deltaX/);
  assert.match(source, /if \(!isDetailCarousel\) \{\s+snapToNearestSlide\("auto"\);/);
  assert.match(source, /noteProductEngagementSignal\(productId, "variation_swipe", variationSwipeWeight\)/);
  assert.match(appSource, /function bindFeedGalleryInteractions\(scope = document\) \{\s+getMarketplaceGalleryTools\(\)\.bindFeedGalleryInteractions\?\.\(scope\);\s+getMarketplaceVideoPlaybackTools\(\)\.bind\?\.\(scope\);\s+\}/);
});

test("marketplace gallery adds one secure ready video slide without collapsing product images", () => {
  const root = path.resolve(__dirname, "..");
  const gallerySource = fs.readFileSync(path.join(root, "src", "marketplace", "gallery.js"), "utf8");
  const playbackSource = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const videoWorkerSource = fs.readFileSync(path.join(root, "backend", "video-background-worker.js"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "worker.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");
  const context = vm.createContext({ window: { WingaModules: { marketplace: {} } } });
  vm.runInContext(gallerySource, context);
  const gallery = context.window.WingaModules.marketplace.createGalleryModule({
    getRenderableMarketplaceImages: (product) => product.images.slice(),
    getImageFallbackDataUri: () => "fallback.jpg",
    sanitizeImageSource: (value, fallback = "") => String(value || fallback),
    escapeHtml: (value) => String(value || "").replace(/"/g, "&quot;"),
    translateUi: (_key, _variables, fallback) => fallback
  });
  const product = {
    name: "Video dress",
    category: "reels",
    images: ["front.jpg", "back.jpg"],
    mediaItems: [
      { type: "image", status: "ready", url: "front.jpg" },
      { type: "image", status: "ready", url: "back.jpg" },
      { type: "video", status: "ready", moderationStatus: "approved", provider: "cloudflare-stream", providerId: "stream-video-ready" }
    ]
  };
  const originalImages = product.images.slice();
  const html = gallery.renderFeedGalleryMarkup(product, "feed");

  assert.deepEqual(product.images, originalImages);
  assert.match(html, /data-feed-gallery-total="3"/);
  assert.equal((html.match(/data-feed-gallery-slide=/g) || []).length, 3);
  assert.match(html, /data-video-provider-id="stream-video-ready"/);
  assert.match(html, /data-video-content-type="reel"/);
  const videoOnlyHtml = gallery.renderFeedGalleryMarkup({
    name: "Video only",
    images: [],
    mediaItems: [{
      type: "video", status: "ready", moderationStatus: "approved",
      provider: "cloudflare-stream", providerId: "stream-video-only", posterUrl: "video-poster.jpg",
      width: 720, height: 1280, aspectRatio: 0.5625
    }]
  }, "feed");
  assert.match(videoOnlyHtml, /data-feed-gallery-total="1"/);
  assert.equal((videoOnlyHtml.match(/data-feed-gallery-slide=/g) || []).length, 1);
  assert.match(videoOnlyHtml, /data-video-provider-id="stream-video-only"/);
  assert.match(videoOnlyHtml, /data-video-content-type="video"/);
  assert.match(videoOnlyHtml, /data-video-audio-toggle/);
  assert.match(videoOnlyHtml, /data-video-audio-state="off"/);
  assert.match(videoOnlyHtml, /icons\/navigation\/volume-x\.svg/);
  assert.match(videoOnlyHtml, /data-feed-gallery-stable-ratio="0.5625"/);
  assert.match(videoOnlyHtml, /--fit-media-aspect-ratio:0.5625/);
  assert.equal(gallery.getStableFeedMediaRatio({
    images: [],
    mediaItems: [{
      type: "video", status: "ready", moderationStatus: "approved",
      provider: "cloudflare-stream", providerId: "stream-video-only",
      width: 720, height: 1280, aspectRatio: 0.5625
    }]
  }, "feed"), "0.5625");
  assert.equal(gallery.getStableFeedMediaRatio(product, "feed"), "4 / 5");
  assert.match(videoOnlyHtml, /src="video-poster.jpg"/);
  assert.doesNotMatch(videoOnlyHtml, /class="feed-gallery-image/);
  const privatePosterHtml = gallery.renderFeedGalleryMarkup({
    name: "Private Stream poster",
    images: [],
    mediaItems: [{
      type: "video", status: "ready", moderationStatus: "approved",
      provider: "cloudflare-stream", providerId: "stream-video-private",
      posterUrl: "https://customer-example.cloudflarestream.com/stream-video-private/thumbnails/thumbnail.jpg"
    }]
  }, "feed");
  assert.equal(privatePosterHtml.includes("customer-example.cloudflarestream.com"), false);
  assert.match(privatePosterHtml, /feed-video-poster-empty/);
  assert.equal(privatePosterHtml.includes("customer-example.cloudflarestream.com"), false);
  const directPublishHtml = gallery.renderFeedGalleryMarkup({
    ...product,
    mediaItems: product.mediaItems.map((item) => item.type === "video"
      ? { ...item, moderationStatus: "pending" }
      : item)
  }, "feed");
  assert.match(directPublishHtml, /data-video-provider-id="stream-video-ready"/);
  assert.match(directPublishHtml, /data-feed-gallery-total="3"/);
  assert.match(playbackSource, /new targetWindow\.IntersectionObserver/);
  assert.match(playbackSource, /tokenCache\.size > maxCachedTokens/);
  assert.match(playbackSource, /\/manifest\/video\.m3u8/);
  assert.match(playbackSource, /vendor\/hls\.light\.min\.js/);
  assert.match(playbackSource, /video\.canPlayType\?\.\("application\/vnd\.apple\.mpegurl"\)/);
  assert.match(playbackSource, /new Hls\(getHlsConfig\(playbackProfile, options\)\)/);
  assert.match(playbackSource, /state\.hls\.destroy/);
  assert.match(buildSource, /node_modules\/hls\.js\/dist\/hls\.light\.min\.js/);
  assert.match(buildSource, /"volume-2", "volume-x"/);
  assert.match(buildSource, /"src\/marketplace\/video-playback\.js"/);
  assert.match(serverSource, /SESSION_ONLY_STORE_TABLES/);
  assert.match(serverSource, /key: "\/api\/media\/videos\/:providerId\/playback-token"/);
  assert.match(workerSource, /const stableFrameRatio = getStableFeedMediaRatio\(product\);/);
  assert.match(workerSource, /const stableMediaRatio = getStableFeedMediaRatio\(product\);/);
  assert.match(playbackSource, /reportMetric\(event, Object\.freeze\(\{ \.\.\.detail \}\)\)/);
  assert.match(playbackSource, /video_playback_started/);
  assert.equal(playbackSource.includes("soundEnabledByUser"), true);
  assert.equal(playbackSource.includes("setVideoAudio(node, state, player, enableSound)"), true);
  assert.equal(playbackSource.includes("maxConcurrentPrewarms"), true);
  assert.equal(playbackSource.includes("prewarmRootMargin"), true);
  assert.equal(playbackSource.includes('prewarmRootMargin || "1800px 0px"'), true);
  assert.equal(playbackSource.includes('profileName === "balanced") return Math.min(2, maxConcurrentPrewarms)'), true);
  assert.equal(playbackSource.includes('video.preload = options.prewarm === true ? "auto" : "metadata"'), true);
  assert.equal(playbackSource.includes("void loadHlsRuntime(targetWindow, targetDocument, translateUi).catch(() => {})"), true);
  assert.equal(playbackSource.includes('node.closest?.(".product-card, .seller-product-card, [data-product-card], [data-feed-gallery-carousel]")'), true);
  assert.equal(playbackSource.includes("activateNode(node, { autoplay: false, prewarm: true })"), true);
  assert.equal(playbackSource.includes('video.addEventListener("loadeddata", revealFirstFrame'), true);
  assert.equal(playbackSource.includes('node.classList.add("is-ready")'), true);
  assert.equal(playbackSource.includes('node.classList.add("is-playing")'), true);
  assert.equal(playbackSource.includes("selectDominantNode"), true);
  assert.equal(playbackSource.includes("userPauseLockNode"), true);
  assert.equal(playbackSource.includes("dominanceSwitchDelta"), true);
  assert.equal(playbackSource.includes("getPlaybackProfile"), true);
  assert.equal(playbackSource.includes("abrEwmaDefaultEstimate"), true);
  assert.equal(playbackSource.includes("video_playback_recovery_attempt"), true);
  assert.equal(playbackSource.includes("maxNetworkRecoveries"), true);
  const playerCssStart = styleSource.indexOf(".feed-video-player{");
  const playerCss = styleSource.slice(playerCssStart, styleSource.indexOf("@media (prefers-reduced-motion:reduce)", playerCssStart));
  assert.equal(playerCss.includes("visibility:hidden;"), true);
  assert.equal(playerCss.includes("opacity:0;"), true);
  assert.equal(playerCss.includes(".feed-video-playback.is-ready .feed-video-player{"), true);
  assert.equal(playerCss.includes("visibility:visible;"), true);
  assert.equal(playerCss.includes("opacity:1;"), true);
  assert.match(styleSource, /\.feed-video-slide,\s*\.feed-video-playback\{[\s\S]*?width:100%;[\s\S]*?max-width:100%;[\s\S]*?margin:0;[\s\S]*?padding:0;/);
  assert.match(playerCss, /\.feed-video-player\{[\s\S]*?width:100%;[\s\S]*?height:100%;[\s\S]*?object-fit:contain;/);
  assert.equal(workerSource.includes("function getReadyStreamVideoItems(product)"), true);
  assert.equal(workerSource.includes('data-video-prewarm="true"'), true);
  assert.equal(workerSource.includes('data-video-content-type="${escapeHtml(videoContentType)}"'), true);
  assert.equal(workerSource.includes("data-video-audio-toggle"), true);
  assert.equal(workerSource.includes("const slidesMarkup ="), true);
  assert.equal(workerSource.includes("__WINGA_BIG_PIPE_VIDEO_TOKEN_PROMISES__"), true);
  assert.equal(workerSource.includes('slice(0, 3)'), true);
  assert.equal(workerSource.includes('hlsPreload.fetchPriority = "high"'), true);
  assert.equal(workerSource.includes('X-CSRF-Token'), true);
  assert.equal(workerSource.includes('applySignedVideoPoster'), true);
  assert.equal(workerSource.includes('node.dataset.videoPosterReady = "true"'), true);
  assert.equal(workerSource.includes('node.querySelector(".feed-video-poster-empty")'), true);
  assert.match(playbackSource, /video_playback_failed/);
  assert.doesNotMatch(playbackSource, /emitMetric\([^\n]+providerId/);
  assert.match(serverSource, /\/api\/ops\/media\/videos\/health/);
  assert.match(serverSource, /readVideoPipelineHealth/);
  assert.doesNotMatch(serverSource, /startVideoCleanupSweeper/);
  assert.doesNotMatch(serverSource, /createVideoSafetyDispatcher/);
  assert.match(videoWorkerSource, /createVideoCleanupProcessor/);
  assert.match(videoWorkerSource, /createVideoSafetyDispatcher/);
});
test("video prewarm consumes the BigPipe token and keeps the poster until the first decoded frame", async () => {
  const root = path.resolve(__dirname, "..");
  const playbackSource = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const observers = [];
  let player = null;
  let playCalls = 0;
  let tokenRequests = 0;
  let loadedSource = "";
  const videoListeners = new Map();
  const video = {
    dataset: {},
    readyState: 0,
    setAttribute: () => {},
    addEventListener(type, handler) {
      const handlers = videoListeners.get(type) || [];
      handlers.push(handler);
      videoListeners.set(type, handlers);
    },
    dispatch(type) {
      (videoListeners.get(type) || []).slice().forEach((handler) => handler());
    },
    play() {
      playCalls += 1;
      return Promise.resolve();
    },
    pause: () => {},
    removeAttribute: () => {},
    load: () => {},
    remove() {
      player = null;
    }
  };
  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) {
      this.targets.add(target);
    }
    unobserve(target) {
      this.targets.delete(target);
    }
  }
  class FakeHls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest" };
    static isSupported() {
      return true;
    }
    constructor() {
      this.handlers = new Map();
    }
    on(type, handler) {
      this.handlers.set(type, handler);
    }
    loadSource(source) {
      loadedSource = source;
    }
    attachMedia() {
      this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.();
    }
    destroy() {}
  }
  const classes = new Set();
  const card = {};
  const node = {
    dataset: { videoProviderId: "stream-video-prewarm", videoTitle: "Video" },
    isConnected: true,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
      contains: (name) => classes.has(name)
    },
    setAttribute: () => {},
    querySelector: (selector) => selector === "[data-stream-player]" ? player : null,
    appendChild(value) {
      player = value;
    },
    closest: () => card,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const targetDocument = {
    visibilityState: "visible",
    querySelector: () => null,
    querySelectorAll: () => [node],
    createElement: (tagName) => {
      assert.equal(tagName, "video");
      return video;
    },
    head: { appendChild: () => {} }
  };
  const targetWindow = {
    WingaModules: { marketplace: {} },
    Hls: FakeHls,
    IntersectionObserver: FakeIntersectionObserver,
    navigator: { connection: { saveData: false } },
    WINGA_BUILD_VERSION: "test",
    __WINGA_BIG_PIPE_VIDEO_TOKEN_PROMISES__: new Map([
      ["stream-video-prewarm", Promise.resolve({ customerCode: "example", token: "signed-token", expiresInSeconds: 300 })]
    ]),
    setTimeout,
    clearTimeout
  };
  const context = vm.createContext({ window: targetWindow });
  vm.runInContext(playbackSource, context);
  const controller = targetWindow.WingaModules.marketplace.createVideoPlaybackController({
    requestPlaybackToken: async () => {
      tokenRequests += 1;
      return { customerCode: "example", token: "signed-token", expiresInSeconds: 300 };
    },
    windowObject: targetWindow,
    documentObject: targetDocument
  });

  controller.bind(targetDocument);
  const prewarmObserver = observers.find((entry) => entry.options.rootMargin === "1800px 0px");
  const playbackObserver = observers.find((entry) => Array.isArray(entry.options.threshold) && entry.options.threshold.includes(0.55));
  assert.ok(prewarmObserver);
  assert.ok(playbackObserver);

  prewarmObserver.callback([{ target: card, isIntersecting: true, intersectionRatio: 1 }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(tokenRequests, 0);
  assert.match(loadedSource, /\/manifest\/video\.m3u8$/);
  assert.equal(node.classList.contains("is-ready"), false);
  assert.equal(playCalls, 0);

  video.readyState = 3;
  video.dispatch("loadeddata");
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(node.classList.contains("is-ready"), true);
  assert.equal(playCalls, 0);

  playbackObserver.callback([{ target: node, isIntersecting: true, intersectionRatio: 0.85 }]);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(playCalls, 1);
  assert.equal(tokenRequests, 0);
});

test("video playback coordinator keeps one active video and honors manual pause", async () => {
  const root = path.resolve(__dirname, "..");
  const playbackSource = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const observers = [];
  const visibilityListeners = [];
  const playersByNode = new Map();

  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
  }

  function createFakeVideo() {
    const listeners = new Map();
    const video = {
      dataset: {},
      paused: true,
      readyState: 4,
      playCalls: 0,
      pauseCalls: 0,
      ownerNode: null,
      setAttribute: () => {},
      removeAttribute: () => {},
      load: () => {},
      addEventListener(type, handler, options = {}) {
        const handlers = listeners.get(type) || [];
        handlers.push({ handler, once: options?.once === true });
        listeners.set(type, handlers);
      },
      dispatch(type) {
        const handlers = (listeners.get(type) || []).slice();
        handlers.forEach((entry) => entry.handler());
        listeners.set(type, handlers.filter((entry) => !entry.once));
      },
      play() {
        this.playCalls += 1;
        this.paused = false;
        this.dispatch("play");
        this.dispatch("playing");
        return Promise.resolve();
      },
      pause() {
        if (this.paused) return;
        this.pauseCalls += 1;
        this.paused = true;
        setTimeout(() => this.dispatch("pause"), 0);
      },
      remove() {
        if (this.ownerNode) playersByNode.delete(this.ownerNode);
      }
    };
    return video;
  }

  class FakeHls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest" };
    static isSupported() { return true; }
    constructor() { this.handlers = new Map(); }
    on(type, handler) { this.handlers.set(type, handler); }
    loadSource() {}
    attachMedia() { this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.(); }
    destroy() {}
  }

  function createNode(providerId, card) {
    const classes = new Set();
    const listeners = new Map();
    const node = {
      dataset: { videoProviderId: providerId, videoTitle: providerId },
      isConnected: true,
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
        contains: (name) => classes.has(name)
      },
      setAttribute: () => {},
      matches: () => false,
      querySelector: (selector) => selector === "[data-stream-player]" ? playersByNode.get(node) || null : null,
      appendChild(player) {
        player.ownerNode = node;
        playersByNode.set(node, player);
      },
      closest: () => card,
      addEventListener(type, handler) { listeners.set(type, handler); },
      removeEventListener(type) { listeners.delete(type); }
    };
    return node;
  }

  const cardOne = {};
  const cardTwo = {};
  const nodeOne = createNode("stream-video-one", cardOne);
  const nodeTwo = createNode("stream-video-two", cardTwo);
  const targetDocument = {
    visibilityState: "visible",
    querySelector: () => null,
    querySelectorAll: () => [nodeOne, nodeTwo],
    createElement: (tagName) => {
      assert.equal(tagName, "video");
      return createFakeVideo();
    },
    addEventListener(type, handler) {
      if (type === "visibilitychange") visibilityListeners.push(handler);
    },
    head: { appendChild: () => {} }
  };
  const targetWindow = {
    WingaModules: { marketplace: {} },
    Hls: FakeHls,
    IntersectionObserver: FakeIntersectionObserver,
    navigator: { connection: { saveData: false } },
    innerHeight: 800,
    WINGA_BUILD_VERSION: "test",
    setTimeout,
    clearTimeout
  };
  const context = vm.createContext({ window: targetWindow });
  vm.runInContext(playbackSource, context);
  const controller = targetWindow.WingaModules.marketplace.createVideoPlaybackController({
    requestPlaybackToken: async (providerId) => ({ customerCode: "example", token: `${providerId}-signed-token`, expiresInSeconds: 300 }),
    windowObject: targetWindow,
    documentObject: targetDocument
  });

  controller.bind(targetDocument);
  const playbackObserver = observers.find((entry) => Array.isArray(entry.options.threshold) && entry.options.threshold.includes(0.55));
  assert.ok(playbackObserver);
  assert.equal(visibilityListeners.length, 1);

  const rootBounds = { top: 0, height: 800 };
  playbackObserver.callback([
    { target: nodeOne, isIntersecting: true, intersectionRatio: 0.85, boundingClientRect: { top: 100, height: 420 }, rootBounds },
    { target: nodeTwo, isIntersecting: true, intersectionRatio: 0.60, boundingClientRect: { top: 480, height: 420 }, rootBounds }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const playerOne = playersByNode.get(nodeOne);
  assert.ok(playerOne);
  assert.equal(playerOne.paused, false);
  assert.equal(playersByNode.has(nodeTwo), false);

  playbackObserver.callback([
    { target: nodeOne, isIntersecting: true, intersectionRatio: 0.56, boundingClientRect: { top: -140, height: 420 }, rootBounds },
    { target: nodeTwo, isIntersecting: true, intersectionRatio: 0.90, boundingClientRect: { top: 200, height: 420 }, rootBounds }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const playerTwo = playersByNode.get(nodeTwo);
  assert.ok(playerTwo);
  assert.equal(playerOne.paused, true);
  assert.equal(playerOne.pauseCalls, 1);
  assert.equal(playerTwo.paused, false);
  assert.equal([playerOne, playerTwo].filter((player) => !player.paused).length, 1);

  playerTwo.pause();
  playbackObserver.callback([
    { target: nodeOne, isIntersecting: true, intersectionRatio: 0.56, boundingClientRect: { top: -140, height: 420 }, rootBounds },
    { target: nodeTwo, isIntersecting: true, intersectionRatio: 0.90, boundingClientRect: { top: 200, height: 420 }, rootBounds }
  ]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(playerTwo.paused, true);
  assert.equal(playerOne.paused, true);

  await playerTwo.play();
  assert.equal(playerTwo.paused, false);
  assert.equal(playerOne.paused, true);

  targetDocument.visibilityState = "hidden";
  visibilityListeners[0]();
  assert.equal(playerTwo.paused, true);
  targetDocument.visibilityState = "visible";
  visibilityListeners[0]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(playerTwo.paused, false);
  assert.equal([playerOne, playerTwo].filter((player) => !player.paused).length, 1);
});
test("video playback adapts to constrained devices and bounds fatal recovery", async () => {
  const root = path.resolve(__dirname, "..");
  const playbackSource = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const observers = [];
  const metrics = [];
  let player = null;
  let hlsInstance = null;

  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      observers.push(this);
    }
    observe() {}
    unobserve() {}
  }

  const videoListeners = new Map();
  const video = {
    dataset: {},
    paused: true,
    readyState: 4,
    setAttribute: () => {},
    removeAttribute: () => {},
    load: () => {},
    addEventListener(type, handler, options = {}) {
      const handlers = videoListeners.get(type) || [];
      handlers.push({ handler, once: options?.once === true });
      videoListeners.set(type, handlers);
    },
    dispatch(type) {
      const handlers = (videoListeners.get(type) || []).slice();
      handlers.forEach((entry) => entry.handler());
      videoListeners.set(type, handlers.filter((entry) => !entry.once));
    },
    play() {
      this.paused = false;
      this.dispatch("play");
      this.dispatch("playing");
      return Promise.resolve();
    },
    pause() {
      if (this.paused) return;
      this.paused = true;
      this.dispatch("pause");
    },
    remove() {
      player = null;
    }
  };

  class FakeHls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest", LEVELS_UPDATED: "levels" };
    static ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
    static isSupported() { return true; }
    constructor(config) {
      this.config = config;
      this.handlers = new Map();
      this.levels = [
        { bitrate: 300000 },
        { bitrate: 800000 },
        { bitrate: 1600000 }
      ];
      this.autoLevelCapping = -1;
      this.startLoadCalls = 0;
      this.recoverMediaErrorCalls = 0;
      this.destroyed = false;
      hlsInstance = this;
    }
    on(type, handler) { this.handlers.set(type, handler); }
    loadSource() {}
    attachMedia() { this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.(); }
    startLoad() { this.startLoadCalls += 1; }
    recoverMediaError() { this.recoverMediaErrorCalls += 1; }
    destroy() { this.destroyed = true; }
    emitError(detail) { this.handlers.get(FakeHls.Events.ERROR)?.("error", detail); }
  }

  const classes = new Set();
  const card = {};
  const node = {
    dataset: { videoProviderId: "stream-adaptive-video", videoTitle: "Adaptive video" },
    isConnected: true,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
      contains: (name) => classes.has(name)
    },
    setAttribute: () => {},
    matches: () => false,
    querySelector: (selector) => selector === "[data-stream-player]" ? player : null,
    appendChild(value) { player = value; },
    closest: () => card,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const connection = {
    saveData: false,
    effectiveType: "2g",
    downlink: 0.6,
    rtt: 650,
    addEventListener: () => {}
  };
  const targetDocument = {
    visibilityState: "visible",
    querySelector: () => null,
    querySelectorAll: () => [node],
    createElement: () => video,
    addEventListener: () => {},
    head: { appendChild: () => {} }
  };
  const targetWindow = {
    WingaModules: { marketplace: {} },
    Hls: FakeHls,
    IntersectionObserver: FakeIntersectionObserver,
    navigator: {
      onLine: true,
      connection,
      deviceMemory: 2,
      hardwareConcurrency: 2
    },
    innerHeight: 800,
    WINGA_BUILD_VERSION: "test",
    addEventListener: () => {},
    setTimeout,
    clearTimeout
  };
  const context = vm.createContext({ window: targetWindow });
  vm.runInContext(playbackSource, context);
  const controller = targetWindow.WingaModules.marketplace.createVideoPlaybackController({
    requestPlaybackToken: async () => ({ customerCode: "example", token: "adaptive-signed-token", expiresInSeconds: 300 }),
    reportMetric: (event, detail) => metrics.push({ event, detail }),
    maxNetworkRecoveries: 1,
    maxMediaRecoveries: 1,
    recoveryBaseDelayMs: 100,
    windowObject: targetWindow,
    documentObject: targetDocument
  });

  controller.bind(targetDocument);
  assert.equal(controller.getPlaybackProfile().name, "constrained");
  const playbackObserver = observers.find((entry) => Array.isArray(entry.options.threshold) && entry.options.threshold.includes(0.55));
  assert.ok(playbackObserver);
  playbackObserver.callback([{
    target: node,
    isIntersecting: true,
    intersectionRatio: 0.9,
    boundingClientRect: { top: 100, height: 500 },
    rootBounds: { top: 0, height: 800 }
  }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(hlsInstance);
  assert.equal(hlsInstance.config.startLevel, 0);
  assert.equal(hlsInstance.config.maxBufferLength, 8);
  assert.equal(hlsInstance.config.maxMaxBufferLength, 12);
  assert.equal(hlsInstance.autoLevelCapping, 1);
  assert.equal(player, video);
  assert.equal(video.paused, false);

  hlsInstance.emitError({ fatal: true, type: FakeHls.ErrorTypes.MEDIA_ERROR, details: "bufferAppendingError" });
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(hlsInstance.recoverMediaErrorCalls, 1);
  assert.equal(player, video);

  hlsInstance.emitError({ fatal: true, type: FakeHls.ErrorTypes.NETWORK_ERROR, details: "fragLoadError" });
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(hlsInstance.startLoadCalls, 1);
  assert.equal(player, video);

  hlsInstance.emitError({ fatal: true, type: FakeHls.ErrorTypes.NETWORK_ERROR, details: "fragLoadError" });
  assert.equal(hlsInstance.destroyed, true);
  assert.equal(player, null);
  assert.equal(node.isConnected, true);
  assert.equal(classes.has("has-playback-error"), true);
  assert.equal(metrics.filter((entry) => entry.event === "video_playback_recovery_attempt").length, 2);
  assert.equal(metrics.filter((entry) => entry.event === "video_playback_failed").length, 1);
});
test("video playback releases resources offline and resumes after network recovery", async () => {
  const root = path.resolve(__dirname, "..");
  const playbackSource = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const observers = [];
  const windowListeners = new Map();
  let connectionChange = null;
  let player = null;
  let hlsCreations = 0;

  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      observers.push(this);
    }
    observe() {}
    unobserve() {}
  }

  function createVideo() {
    const listeners = new Map();
    return {
      dataset: {},
      paused: true,
      readyState: 4,
      setAttribute: () => {},
      removeAttribute: () => {},
      load: () => {},
      addEventListener(type, handler, options = {}) {
        const handlers = listeners.get(type) || [];
        handlers.push({ handler, once: options?.once === true });
        listeners.set(type, handlers);
      },
      dispatch(type) {
        const handlers = (listeners.get(type) || []).slice();
        handlers.forEach((entry) => entry.handler());
        listeners.set(type, handlers.filter((entry) => !entry.once));
      },
      play() {
        this.paused = false;
        this.dispatch("play");
        this.dispatch("playing");
        return Promise.resolve();
      },
      pause() {
        if (this.paused) return;
        this.paused = true;
        this.dispatch("pause");
      },
      remove() {
        if (player === this) player = null;
      }
    };
  }

  class FakeHls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest", LEVELS_UPDATED: "levels" };
    static ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
    static isSupported() { return true; }
    constructor(config) {
      this.config = config;
      this.handlers = new Map();
      this.levels = [{ bitrate: 400000 }, { bitrate: 1800000 }];
      hlsCreations += 1;
    }
    on(type, handler) { this.handlers.set(type, handler); }
    loadSource() {}
    attachMedia() { this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.(); }
    destroy() {}
  }

  const classes = new Set();
  const card = {};
  const node = {
    dataset: { videoProviderId: "stream-network-lifecycle", videoTitle: "Network lifecycle video" },
    isConnected: true,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
      contains: (name) => classes.has(name)
    },
    setAttribute: () => {},
    matches: () => false,
    querySelector: (selector) => selector === "[data-stream-player]" ? player : null,
    appendChild(value) { player = value; },
    closest: () => card,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const connection = {
    saveData: false,
    effectiveType: "4g",
    downlink: 10,
    rtt: 50,
    addEventListener(type, handler) {
      if (type === "change") connectionChange = handler;
    }
  };
  const navigatorObject = {
    onLine: true,
    connection,
    deviceMemory: 8,
    hardwareConcurrency: 8
  };
  const targetDocument = {
    visibilityState: "visible",
    querySelector: () => null,
    querySelectorAll: () => [node],
    createElement: () => createVideo(),
    addEventListener: () => {},
    head: { appendChild: () => {} }
  };
  const targetWindow = {
    WingaModules: { marketplace: {} },
    Hls: FakeHls,
    IntersectionObserver: FakeIntersectionObserver,
    navigator: navigatorObject,
    innerHeight: 800,
    WINGA_BUILD_VERSION: "test",
    addEventListener(type, handler) { windowListeners.set(type, handler); },
    setTimeout,
    clearTimeout
  };
  const context = vm.createContext({ window: targetWindow });
  vm.runInContext(playbackSource, context);
  const controller = targetWindow.WingaModules.marketplace.createVideoPlaybackController({
    requestPlaybackToken: async () => ({ customerCode: "example", token: "network-lifecycle-token", expiresInSeconds: 300 }),
    windowObject: targetWindow,
    documentObject: targetDocument
  });

  controller.bind(targetDocument);
  const playbackObserver = observers.find((entry) => Array.isArray(entry.options.threshold) && entry.options.threshold.includes(0.55));
  playbackObserver.callback([{
    target: node,
    isIntersecting: true,
    intersectionRatio: 0.9,
    boundingClientRect: { top: 120, height: 480 },
    rootBounds: { top: 0, height: 800 }
  }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(controller.getPlaybackProfile().name, "fast");
  assert.equal(hlsCreations, 1);
  assert.equal(player?.paused, false);

  navigatorObject.onLine = false;
  windowListeners.get("offline")();
  assert.equal(player, null);

  navigatorObject.onLine = true;
  windowListeners.get("online")();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(hlsCreations, 2);
  assert.equal(player?.paused, false);

  connection.saveData = true;
  connectionChange();
  assert.equal(player, null);
  playbackObserver.callback([{
    target: node,
    isIntersecting: true,
    intersectionRatio: 0.9,
    boundingClientRect: { top: 120, height: 480 },
    rootBounds: { top: 0, height: 800 }
  }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(player, null);

  connection.saveData = false;
  connectionChange();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(hlsCreations, 3);
  assert.equal(player?.paused, false);
});
test("style intelligence builds private aggregate buyer profiles and bounded product scores", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "style-intelligence.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date
  });
  vm.runInContext(source, context);
  const engine = context.window.WingaModules.marketplace.createStyleIntelligence({
    inferTopCategoryValue: (category) => String(category || "").split("-")[0],
    config: { maxStyleBoost: 120 }
  });
  const productMap = new Map([
    ["dress-white", {
      id: "dress-white",
      category: "fashion-dress",
      name: "Elegant white cotton wedding dress",
      color: "white",
      size: "M",
      material: "cotton",
      price: 65000
    }],
    ["shoe-black", {
      id: "shoe-black",
      category: "shoes",
      name: "Black office leather shoes",
      color: "black",
      material: "leather",
      price: 120000
    }]
  ]);
  const profile = engine.buildStyleProfile({
    viewedProductIds: ["dress-white"],
    savedProductIds: ["dress-white"],
    purchasedProductIds: ["dress-white"],
    demandProductIds: ["dress-white"],
    searchTerms: ["white wedding cotton"],
    categories: ["fashion-dress"]
  }, {
    getProductById: (id) => productMap.get(id)
  });
  const matching = engine.scoreProductStyle({
    id: "next-dress",
    category: "fashion-dress",
    name: "White cotton party dress",
    color: "white",
    material: "cotton",
    price: 70000
  }, profile);
  const unrelated = engine.scoreProductStyle(productMap.get("shoe-black"), profile);

  assert.equal(profile.privacy, "aggregate-style-only");
  assert.equal(profile.signalCount >= 4, true);
  assert.equal(profile.colors.some((entry) => entry.key === "white"), true);
  assert.equal(profile.categories.some((entry) => entry.key === "fashion-dress"), true);
  assert.equal(matching.score > unrelated.score, true);
  assert.equal(matching.score <= 120, true);
  assert.deepEqual(Object.keys(profile).includes("buyerId"), false);
  assert.match(source, /window\.WingaModules\.marketplace\.createStyleIntelligence = createStyleIntelligence;/);
});

test("seller quality intelligence scores operational trust signals without follower dependence", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "seller-quality-intelligence.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date
  });
  vm.runInContext(source, context);
  const engine = context.window.WingaModules.marketplace.createSellerQualityIntelligence({
    config: { maxQualityBoost: 150 }
  });
  const good = engine.buildSellerQualitySnapshot("seller-good", {
    seller: { username: "seller-good", status: "active", verifiedSeller: true, followers: 100000 },
    products: [
      { id: "p1", uploadedBy: "seller-good", status: "approved", demandSummary: { demandScore: 20, waitingUsers: 6, restockInterest: 3 } },
      { id: "p2", uploadedBy: "seller-good", status: "approved" }
    ],
    orders: [
      { sellerUsername: "seller-good", buyerUsername: "buyer-a", status: "delivered" },
      { sellerUsername: "seller-good", buyerUsername: "buyer-a", status: "delivered" },
      { sellerUsername: "seller-good", buyerUsername: "buyer-b", status: "confirmed" }
    ],
    messages: [
      { senderId: "buyer-a", receiverId: "seller-good", timestamp: "2026-07-04T08:00:00.000Z" },
      { senderId: "seller-good", receiverId: "buyer-a", timestamp: "2026-07-04T09:00:00.000Z" }
    ],
    reviewSummary: { averageRating: 4.8, totalReviews: 8 }
  });
  const risky = engine.buildSellerQualitySnapshot("seller-risky", {
    seller: { username: "seller-risky", status: "flagged", verifiedSeller: false, followers: 1000000 },
    products: [{ id: "p3", uploadedBy: "seller-risky", status: "approved" }],
    orders: [
      { sellerUsername: "seller-risky", buyerUsername: "buyer-c", status: "cancelled" },
      { sellerUsername: "seller-risky", buyerUsername: "buyer-d", status: "cancelled" }
    ],
    messages: [
      { senderId: "buyer-c", receiverId: "seller-risky", timestamp: "2026-07-01T08:00:00.000Z" }
    ],
    reviewSummary: { averageRating: 2.4, totalReviews: 2 },
    complaintCount: 3
  });

  assert.equal(good.trustScore > risky.trustScore, true);
  assert.equal(good.qualityScore > risky.qualityScore, true);
  assert.equal(good.activityScore > risky.activityScore, true);
  assert.equal(good.components.repeatBuyers, 1);
  assert.equal(good.antiManipulation.followerCountIgnored, true);
  assert.equal(engine.getRankingBoost(good) > engine.getRankingBoost(risky), true);
  assert.equal(engine.getRankingBoost(good) <= 150, true);
  assert.equal(engine.getTransparentReasons(good).includes("completed deliveries"), true);
  assert.match(source, /window\.WingaModules\.marketplace\.createSellerQualityIntelligence = createSellerQualityIntelligence;/);
});

test("market intelligence produces regional time-aware demand insights", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "market-intelligence.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date
  });
  vm.runInContext(source, context);
  const engine = context.window.WingaModules.marketplace.createMarketIntelligence({
    inferTopCategoryValue: (category) => String(category || "").split("-")[0],
    config: { maxMarketBoost: 140 }
  });
  const products = [
    {
      id: "white-dress",
      uploadedBy: "seller-a",
      name: "White wedding dress size M",
      category: "fashion-dress",
      color: "white",
      size: "M",
      location: "Dar es Salaam",
      createdAt: "2026-07-02T10:00:00.000Z",
      views: 100,
      likes: 10,
      demandSummary: {
        demandScore: 42,
        waitingUsers: 8,
        restockInterest: 5,
        topColors: [{ color: "white", count: 8 }],
        topSizes: [{ size: "M", count: 6 }],
        lastDemandAt: "2026-07-04T09:00:00.000Z"
      }
    },
    {
      id: "old-shirt",
      uploadedBy: "seller-b",
      name: "Old blue shirt",
      category: "fashion-shirt",
      color: "blue",
      location: "Mwanza",
      createdAt: "2026-05-01T10:00:00.000Z",
      views: 20,
      likes: 1
    },
    {
      id: "sold-out-shoes",
      uploadedBy: "seller-a",
      name: "Black office shoes",
      category: "shoes",
      color: "black",
      availability: "sold_out",
      location: "Dar es Salaam",
      demandSummary: {
        demandScore: 30,
        waitingUsers: 4,
        restockInterest: 4,
        lastDemandAt: "2026-07-03T09:00:00.000Z"
      }
    }
  ];
  const insights = engine.analyzeMarket({
    products,
    searchTerms: ["white dress", "black shoes"],
    searchDemand: {
      trendingSearches: [{ query: "white dress", queryKey: "white-dress", category: "fashion-dress", searches: 12, score: 24 }],
      zeroResultOpportunities: [{ query: "linen shirt", queryKey: "linen-shirt", category: "fashion-shirt", searches: 9, score: 18 }],
      lowSupplyOpportunities: [{ query: "black shoes", queryKey: "black-shoes", category: "shoes", searches: 8, score: 16 }]
    },
    messages: [
      { productId: "white-dress", message: "Nahitaji white dress size M", timestamp: "2026-07-04T09:30:00.000Z" }
    ],
    regionQuery: "Dar",
    now: new Date("2026-07-04T10:00:00.000Z").getTime()
  });
  const sellerInsights = engine.filterInsightsForSeller(insights, "seller-a");

  assert.equal(insights.risingDemandProducts[0].productId, "white-dress");
  assert.equal(insights.likelySellOutProducts.some((item) => item.productId === "sold-out-shoes"), true);
  assert.equal(insights.highDemandColors.some((item) => item.color === "white"), true);
  assert.equal(insights.highDemandSizes.some((item) => item.size === "m"), true);
  assert.equal(insights.regionalTrends.some((item) => item.region.includes("dar")), true);
  assert.equal(insights.categoryOpportunities.some((item) => item.category === "fashion-dress"), true);
  assert.equal(insights.stockingRecommendations.length > 0, true);
  assert.equal(insights.zeroResultOpportunities.some((item) => item.query === "linen shirt"), true);
  assert.equal(insights.lowSupplyOpportunities.some((item) => item.query === "black shoes"), true);
  assert.equal(insights.trendingSearches.some((item) => item.query === "white dress"), true);
  assert.equal(insights.trendAlerts.length > 0, true);
  assert.equal(engine.getProductMarketBoost(products[0], insights) > engine.getProductMarketBoost(products[1], insights), true);
  assert.equal(sellerInsights.risingDemandProducts.every((item) => item.sellerId === "seller-a"), true);
  assert.match(source, /window\.WingaModules\.marketplace\.createMarketIntelligence = createMarketIntelligence;/);
});

test("market analytics interpolates missing catalog titles and never treats shops as regions", () => {
  const root = path.resolve(__dirname, "..");
  const targetWindow = {
    WingaModules: { marketplace: {} },
    setTimeout() {},
    dispatchEvent() {},
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } }
  };
  const context = vm.createContext({ window: targetWindow, Intl, Date });
  for (const file of ["src/localization/runtime.js", "src/marketplace/market-intelligence.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  }
  const runtime = targetWindow.WingaModules.localization.createRuntime({ window: targetWindow });
  const engine = targetWindow.WingaModules.marketplace.createMarketIntelligence({ translate: runtime.translate });
  const product = { id: "dress", name: "White dress", category: "dresses", shop: "rey", views: 10,
    demandSummary: { demandScore: 20 } };
  const unknown = engine.analyzeMarket({ products: [product] });
  assert.equal(unknown.regionalTrends.length, 0);
  assert.equal(unknown.productScores.dress.region, "");
  assert.equal(unknown.stockingRecommendations[0].title, "Stock more dresses");
  assert.equal(unknown.trendAlerts[0].title, "White dress is gaining demand");
  const located = engine.analyzeMarket({ products: [{ ...product, location: "Mwanza" }] });
  assert.equal(located.regionalTrends[0].region, "mwanza");
  assert.equal(located.stockingRecommendations.find(item => item.type === "region").title, "Watch demand in mwanza");
  assert.equal(runtime.translate("", { count: 0 }, "Count {count}"), "Count 0");
  assert.equal(runtime.translate("missing", { value: "$&" }, "Value {value}"), "Value $&");
});

test("search demand intelligence aggregates anonymous zero-result and low-supply opportunities", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "search-demand-intelligence.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date,
    Math
  });
  vm.runInContext(source, context);
  const engine = context.window.WingaModules.marketplace.createSearchDemandIntelligence({
    config: {
      dedupeWindowMs: 10,
      notifyThreshold: 2
    }
  });
  const collector = engine.createCollector();
  const zero = collector.record({
    query: "white linen dress",
    source: "text",
    resultCount: 0,
    filters: { location: "Dar es Salaam", maxPrice: 70000 }
  });
  const duplicate = collector.record({
    query: "white linen dress",
    source: "text",
    resultCount: 0,
    filters: { location: "Dar es Salaam", maxPrice: 70000 }
  });
  const lowSupply = collector.record({
    query: "black office shoes",
    source: "image",
    resultCount: 2,
    results: [{ id: "shoe-1", category: "shoes", color: "black" }],
    filters: { location: "Dar es Salaam" }
  });
  collector.markClick("shoe-1", "black office shoes");
  const pendingBeforeSync = collector.getPendingEvents(25);
  assert.equal(pendingBeforeSync.length, 2);
  assert.equal(collector.markSynced(pendingBeforeSync.map((event) => event.eventId)), 2);
  assert.equal(collector.getPendingEvents(25).length, 0);
  collector.markNoClick("white linen dress");
  assert.equal(collector.getPendingEvents(25).length, 1);
  assert.equal(collector.getPendingEvents(25)[0].noClick, true);
  const analytics = engine.aggregate(collector.getEvents(), {
    now: Date.now()
  });
  const opportunities = engine.createOpportunitySummary(analytics);

  assert.equal(zero.accepted, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(lowSupply.accepted, true);
  assert.equal(collector.getEvents().every((event) => event.anonymous === true), true);
  assert.equal(collector.getEvents().some((event) => Object.prototype.hasOwnProperty.call(event, "buyerId")), false);
  assert.equal(analytics.zeroResultOpportunities.some((item) => item.query === "white linen dress"), true);
  assert.equal(analytics.lowSupplyOpportunities.some((item) => item.query === "black office shoes"), true);
  assert.equal(analytics.mostSearchedColors.some((item) => item.color === "white" || item.color === "black"), true);
  assert.equal(opportunities.marketOpportunities.length > 0, true);
  assert.equal(analytics.privacy, "anonymous-aggregate-only");
  assert.match(source, /window\.WingaModules\.marketplace\.createSearchDemandIntelligence = createSearchDemandIntelligence;/);
});

test("feed intelligence ranks home feed without mutating pagination products", () => {
  const root = path.resolve(__dirname, "..");
  const styleSource = fs.readFileSync(path.join(root, "src", "marketplace", "style-intelligence.js"), "utf8");
  const sellerQualitySource = fs.readFileSync(path.join(root, "src", "marketplace", "seller-quality-intelligence.js"), "utf8");
  const searchDemandSource = fs.readFileSync(path.join(root, "src", "marketplace", "search-demand-intelligence.js"), "utf8");
  const marketSource = fs.readFileSync(path.join(root, "src", "marketplace", "market-intelligence.js"), "utf8");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "feed-intelligence.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date
  });
  vm.runInContext(styleSource, context);
  vm.runInContext(sellerQualitySource, context);
  vm.runInContext(searchDemandSource, context);
  vm.runInContext(marketSource, context);
  vm.runInContext(source, context);
  const engine = context.window.WingaModules.marketplace.createFeedIntelligence({
    inferTopCategoryValue: (category) => String(category || "").split("-")[0],
    getEngagementScore: (product) => Number(product.views || 0) + Number(product.likes || 0) * 3,
    config: {
      freshProtectionWindowMs: 20 * 60 * 1000,
      freshTopSlots: 1,
      sellerCap: 2
    }
  });
  const now = new Date("2026-07-04T10:00:00.000Z").getTime();
  const products = [
    { id: "old-seller-a-1", uploadedBy: "seller-a", category: "fashion-dress", createdAt: "2026-07-01T10:00:00.000Z", views: 500, likes: 20 },
    { id: "fresh", uploadedBy: "seller-b", category: "shoes", createdAt: "2026-07-04T09:55:00.000Z", views: 1, likes: 0 },
    { id: "followed", uploadedBy: "seller-followed", category: "fashion-shirt", createdAt: "2026-07-02T10:00:00.000Z", views: 5, likes: 1 },
    { id: "demand", uploadedBy: "seller-c", category: "fashion-dress", createdAt: "2026-07-02T11:00:00.000Z", views: 2, likes: 0, demandSummary: { demandScore: 30, waitingUsers: 5, restockInterest: 4 } },
    { id: "old-seller-a-2", uploadedBy: "seller-a", category: "fashion-dress", createdAt: "2026-07-01T09:00:00.000Z", views: 450, likes: 18 },
    { id: "old-seller-a-1", uploadedBy: "seller-a", category: "fashion-dress", createdAt: "2026-07-01T10:00:00.000Z", views: 500, likes: 20 }
  ];

  const ranked = engine.rankHomeFeed(products, {
    now,
    followedSellerIds: ["seller-followed"],
    preferredCategories: ["fashion"],
    sellerQualitySnapshots: {
      "seller-followed": {
        trustScore: 86,
        qualityScore: 82,
        activityScore: 66
      }
    },
    marketInsights: {
      productScores: {
        demand: {
          marketScore: 180,
          sellOutRisk: 72
        }
      }
    },
    styleProfile: {
      categories: [{ key: "fashion-dress", score: 180 }],
      topCategories: [{ key: "fashion", score: 110 }],
      colors: [],
      sizes: [],
      brands: [],
      materials: [],
      fashionStyles: [],
      priceRanges: [],
      signalCount: 4
    }
  });

  assert.equal(ranked[0].id, "fresh");
  const diagnostics = engine.getLastRankingDiagnostics();
  assert.equal(diagnostics.inputCount, products.length);
  assert.equal(diagnostics.uniqueCount, 5);
  assert.equal(diagnostics.outputCount, ranked.length);
  assert.equal(diagnostics.duplicateCount, 1);
  assert.equal(diagnostics.freshProtectedCount, 1);
  assert.equal(typeof diagnostics.topSellerConcentration, "number");
  assert.equal(diagnostics.budgets.marketDemand > 0, true);
  assert.equal(new Set(ranked.map((product) => product.id)).size, ranked.length);
  assert.equal(ranked.some((product) => product.id === "followed"), true);
  assert.equal(ranked.some((product) => product.id === "demand"), true);
  assert.deepEqual(products.map((product) => product.id), [
    "old-seller-a-1",
    "fresh",
    "followed",
    "demand",
    "old-seller-a-2",
    "old-seller-a-1"
  ]);
  assert.match(source, /window\.WingaModules\.marketplace\.createFeedIntelligence = createFeedIntelligence;/);
  assert.ok(
    buildSource.indexOf('"src/marketplace/style-intelligence.js"') < buildSource.indexOf('"src/marketplace/feed-intelligence.js"'),
    "style intelligence must be bundled before feed intelligence consumers"
  );
  assert.ok(
    buildSource.indexOf('"src/marketplace/seller-quality-intelligence.js"') < buildSource.indexOf('"src/marketplace/feed-intelligence.js"'),
    "seller quality intelligence must be bundled before feed intelligence consumers"
  );
  assert.ok(
    buildSource.indexOf('"src/marketplace/search-demand-intelligence.js"') < buildSource.indexOf('"src/marketplace/market-intelligence.js"'),
    "search demand intelligence must be bundled before market intelligence consumers"
  );
  assert.ok(
    buildSource.indexOf('"src/marketplace/market-intelligence.js"') < buildSource.indexOf('"src/marketplace/feed-intelligence.js"'),
    "market intelligence must be bundled before feed intelligence consumers"
  );
  assert.ok(
    buildSource.indexOf('"src/marketplace/feed-intelligence.js"') < buildSource.indexOf('"src/marketplace/discovery.js"'),
    "feed intelligence must be bundled before discovery/home ranking consumers"
  );
  assert.match(source, /style:\s*getStyleScore\(product, context\)/);
  assert.match(source, /sellerQuality:\s*getSellerQualityScore\(product, context\)/);
  assert.match(source, /market:\s*getMarketScore\(product, context\)/);
  assert.match(source, /maxPersonalizationBudget/);
  assert.match(source, /maxMarketDemandBudget/);
  assert.match(source, /rawScore/);
  assert.match(source, /getLastRankingDiagnostics/);
  assert.match(source, /topSellerConcentration/);
  const safetyEngine = context.window.WingaModules.marketplace.createFeedIntelligence({
    getEngagementScore: (product) => Number(product.views || 0),
    config: {
      freshProtectionWindowMs: 20 * 60 * 1000,
      freshTopSlots: 1,
      sellerCap: 2,
      maxEngagementBudget: 160,
      maxMarketDemandBudget: 180,
      maxPersonalizationBudget: 220
    }
  });
  const safetyRanked = safetyEngine.rankHomeFeed([
    { id: "fresh-safe", uploadedBy: "seller-fresh", createdAt: "2026-07-04T09:58:00.000Z", views: 0 },
    { id: "old-hype-1", uploadedBy: "seller-hype", createdAt: "2026-06-01T09:00:00.000Z", views: 999999, demandSummary: { demandScore: 999, waitingUsers: 999, restockInterest: 999 } },
    { id: "old-hype-2", uploadedBy: "seller-hype", createdAt: "2026-06-01T08:00:00.000Z", views: 999999, demandSummary: { demandScore: 999, waitingUsers: 999, restockInterest: 999 } },
    { id: "old-hype-3", uploadedBy: "seller-hype", createdAt: "2026-06-01T07:00:00.000Z", views: 999999, demandSummary: { demandScore: 999, waitingUsers: 999, restockInterest: 999 } },
    { id: "balanced", uploadedBy: "seller-balanced", createdAt: "2026-07-03T09:00:00.000Z", views: 5 }
  ], { now });
  const safetyScore = safetyEngine.scoreProduct({
    id: "old-hype-1",
    uploadedBy: "seller-hype",
    createdAt: "2026-06-01T09:00:00.000Z",
    views: 999999,
    demandSummary: { demandScore: 999, waitingUsers: 999, restockInterest: 999 }
  }, {}, now);
  assert.equal(safetyRanked[0].id, "fresh-safe");
  assert.equal(safetyRanked.slice(0, 4).filter((product) => product.uploadedBy === "seller-hype").length <= 2, true);
  assert.equal(safetyScore.score.engagement, 160);
  assert.equal(safetyScore.score.marketDemand, 180);
  assert.match(appSource, /function getHomeFeedIntelligenceEngine\(\)/);
  assert.match(appSource, /function getHomeFeedStyleProfile\(\)/);
  assert.match(appSource, /function getSellerQualitySnapshot\(username\)/);
  assert.match(appSource, /function getMarketInsights\(productList = products, options = \{\}\)/);
  assert.match(appSource, /function getHomeFeedDecisionAuthority\(\)/);
  assert.match(appSource, /getHomeFeedIntelligenceEngine\(\)\?\.rankHomeFeed\?\.\(items, context\)/);
  assert.match(appSource, /decisionAuthority\.rankHomeFeed\(visibleList, getHomeFeedIntelligenceContext\(visibleList\)\)/);
});

test("feed intelligence rewards higher intelligenceScore without penalizing zero score", () => {
  const root = path.resolve(__dirname, "..");
  const styleSource = fs.readFileSync(path.join(root, "src", "marketplace", "style-intelligence.js"), "utf8");
  const sellerQualitySource = fs.readFileSync(path.join(root, "src", "marketplace", "seller-quality-intelligence.js"), "utf8");
  const searchDemandSource = fs.readFileSync(path.join(root, "src", "marketplace", "search-demand-intelligence.js"), "utf8");
  const marketSource = fs.readFileSync(path.join(root, "src", "marketplace", "market-intelligence.js"), "utf8");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "feed-intelligence.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date
  });
  vm.runInContext(styleSource, context);
  vm.runInContext(sellerQualitySource, context);
  vm.runInContext(searchDemandSource, context);
  vm.runInContext(marketSource, context);
  vm.runInContext(source, context);
  const engine = context.window.WingaModules.marketplace.createFeedIntelligence({
    getEngagementScore: (product) => Number(product.views || 0) + Number(product.likes || 0) * 3,
    config: {
      freshTopSlots: 0,
      maxIntelligenceBoost: 120,
      intelligenceScoreSaturation: 100
    }
  });
  const now = new Date("2026-07-04T10:00:00.000Z").getTime();
  const sharedProduct = {
    uploadedBy: "seller-a",
    category: "fashion-dress",
    createdAt: "2026-07-01T10:00:00.000Z",
    views: 20,
    likes: 2
  };
  const products = [
    { ...sharedProduct, id: "zero-score", intelligenceScore: 0 },
    { ...sharedProduct, id: "high-score", intelligenceScore: 90 },
    { ...sharedProduct, id: "missing-score" }
  ];
  const ranked = engine.rankHomeFeed(products, { now });
  const zeroScore = engine.scoreProduct(products[0], {}, now);
  const missingScore = engine.scoreProduct(products[2], {}, now);
  const saturatedScore = engine.scoreProduct({ ...sharedProduct, id: "saturated-score", intelligenceScore: 500 }, {}, now);

  assert.equal(ranked.indexOf(products[1]) < ranked.indexOf(products[0]), true);
  assert.equal(ranked.includes(products[0]), true);
  assert.equal(ranked.includes(products[2]), true);
  assert.equal(zeroScore.totalScore >= 0, true);
  assert.equal(missingScore.totalScore >= 0, true);
  assert.equal(zeroScore.score.intelligence, 0);
  assert.equal(missingScore.score.intelligence, 0);
  assert.equal(saturatedScore.score.intelligence, 120);
});

test("product detail continuation uses backend-backed endless feed state and feed media fit", () => {
  const root = path.resolve(__dirname, "..");
  const controllerSource = fs.readFileSync(path.join(root, "src", "product-detail", "controller.js"), "utf8");
  const gallerySource = fs.readFileSync(path.join(root, "src", "marketplace", "gallery.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");

  assert.match(controllerSource, /backendStageState:\s*\{\}/);
  assert.match(controllerSource, /backendStageIndex:\s*0/);
  assert.match(controllerSource, /async function loadNextDetailContinuationPage\(seedProduct\)/);
  assert.match(controllerSource, /\["seller", "category", "general"\]/);
  assert.match(controllerSource, /deps\.loadDetailContinuationProducts\(seedProduct/);
  assert.match(controllerSource, /function rememberRenderedDetailContinuationIds\(modal\)/);
  assert.match(controllerSource, /function filterDetailContinuationDescriptor\(descriptor\)/);
  assert.match(controllerSource, /async function hydrateDetailContinuousAnchor\(modal, anchor, product\)/);
  assert.match(controllerSource, /detailContinuousRuntime\.exhausted/);
  assert.match(appSource, /loadDetailContinuationProducts: loadProductDetailContinuationProducts/);
  assert.match(appSource, /async function loadProductDetailContinuationProducts\(product, options = \{\}\)/);
  assert.match(appSource, /surface: `detail-continuation-seller:\$\{product\.id\}`/);
  assert.match(appSource, /surface: `detail-continuation-category:\$\{product\.id\}`/);
  assert.match(appSource, /surface: `detail-continuation-general:\$\{product\.id\}`/);
  assert.match(gallerySource, /const usesFeedMediaFit = isFeedSurface \|\| isDetailContinuationSurface;/);
  assert.match(gallerySource, /isFeedSurface\s+\?\s+"contain"/);
  assert.match(gallerySource, /isDetailContinuationSurface\s+\?\s+"contain"/);
  assert.match(styleSource, /\.feed-gallery-preview\[data-feed-gallery-surface="detail-continuation"\] \.feed-gallery-carousel-track,[\s\S]*height:100% !important;/);
  assert.match(styleSource, /\.feed-gallery-preview\[data-feed-gallery-surface="detail-continuation"\] \.feed-gallery-carousel-slide,[\s\S]*min-height:100% !important;/);
});

test("marketplace image loader is a bundled module dependency, not an app fallback", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const imageLoaderSource = fs.readFileSync(path.join(root, "src", "marketplace", "image-loader.js"), "utf8");

  assert.match(imageLoaderSource, /function createImageLoaderModule\(deps = \{\}\)/);
  assert.match(imageLoaderSource, /window\.WingaModules\.marketplace\.createImageLoaderModule = createImageLoaderModule/);
  assert.match(appSource, /const createMarketplaceImageLoaderModule = window\.WingaModules\.marketplace\.createImageLoaderModule;/);
  assert.doesNotMatch(appSource, /createMarketplaceImageLoaderModule = window\.WingaModules\.marketplace\.createImageLoaderModule \|\|/);
  assert.match(appSource, /Winga marketplace image loader module is required before app boot/);
  assert.ok(
    buildSource.indexOf('"src/marketplace/image-loader.js"') < buildSource.indexOf('"src/marketplace/ui.js"'),
    "image loader must be bundled before marketplace UI and app boot"
  );
});

test("app events module controls global listener registration", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "app", "events.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const calls = [];
  const target = {
    id: "target",
    addEventListener: (type, handler, options) => calls.push(["add", type, handler, options]),
    removeEventListener: (type, handler, options) => calls.push(["remove", type, handler, options])
  };
  const context = vm.createContext({
    window: { WingaModules: { app: {} } },
    document: {},
    AbortController: undefined
  });
  vm.runInContext(source, context);
  const events = context.window.WingaModules.app.createAppEventsModule();
  const handler = () => {};

  events.register({ target, type: "click", handler, key: "target:click" });
  events.register({ target, type: "click", handler, key: "target:click" });

  assert.equal(calls.filter(([kind]) => kind === "add").length, 1);
  const registeredKeys = events.getRegisteredKeys();
  assert.equal(registeredKeys.length, 1);
  assert.equal(registeredKeys[0], "target:click");
  assert.equal(events.unregister("target:click"), true);
  assert.equal(calls.filter(([kind]) => kind === "remove").length, 1);
  assert.match(registrySource, /window\.WingaModules\.app = window\.WingaModules\.app \|\| \{\};/);
  assert.match(source, /window\.WingaModules\.app\.createAppEventsModule = createAppEventsModule;/);
  assert.match(appSource, /function registerAppEvent\(target, type, handler, options = undefined, key = ""\)/);
  assert.match(appSource, /registerAppEvent\(window, "scroll"/);
  assert.match(appSource, /registerAppEvent\(window, "winga:products-hydrated"/);
  assert.match(appSource, /registerAppEvent\(document, "visibilitychange"/);
  assert.ok(
    buildSource.indexOf('"src/app/events.js"') < buildSource.indexOf('"src/auth/permissions.js"'),
    "app events module must be bundled before app/auth boot code"
  );
});

test("auth session runtime module owns restore token and reporting", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "auth", "session-runtime.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { auth: {} } }
  });
  vm.runInContext(source, context);

  const events = [];
  const bootPhases = [];
  let currentSession = null;
  let cancelReason = "";
  let loginPayload = null;
  const runtime = context.window.WingaModules.auth.createSessionRuntimeModule({
    bootTimeoutMs: 50,
    getBootstrapSession: () => ({ token: "cached-token" }),
    cancelDataLayerSessionRestore: (reason) => { cancelReason = reason; },
    isLifecycleEpochCurrent: (epoch) => epoch === 7,
    isStaffRole: (role) => role === "admin",
    applySessionState: (session) => { currentSession = session; },
    getCurrentSession: () => currentSession,
    saveSessionUser: (session) => events.push(["save", session?.username || ""]),
    loginSuccess: (...args) => { loginPayload = args; },
    clearSessionUser: () => events.push(["clear"]),
    reportClientEvent: (level, eventName) => events.push([level, eventName]),
    reportBootPhase: (phase, contextPayload) => bootPhases.push([phase, contextPayload]),
    captureClientError: (eventName) => events.push(["error", eventName]),
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {}
  });

  runtime.cancelPendingSessionRestore("manual_login");
  assert.equal(cancelReason, "manual_login");
  assert.ok(events.some((entry) => entry[1] === "session_restore_cancelled"));

  runtime.startBackgroundSessionRestore(Promise.resolve({ username: "old-user", role: "seller" }), {
    username: "old-user",
    role: "seller",
    token: "stale-token"
  }, { lifecycleEpoch: 7 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loginPayload, null);

  runtime.startBackgroundSessionRestore(Promise.resolve({ username: "maria", role: "admin", primaryCategory: "fashion" }), {
    username: "maria",
    role: "admin",
    token: "cached-token"
  }, { lifecycleEpoch: 7 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(currentSession.username, "maria");
  assert.equal(loginPayload[0], "maria");
  assert.equal(loginPayload[3].forceView, "admin");
  assert.equal(loginPayload[3].preserveCommerceInteraction, false);
  for (const [cachedUser, cachedRole, restoredUser, restoredRole, expected] of [
    ["maria", "seller", "maria", "seller", true],
    ["maria", "buyer", "maria", "seller", false],
    ["maria", "seller", "another", "seller", false]
  ]) {
    runtime.startBackgroundSessionRestore(Promise.resolve({ username: restoredUser, role: restoredRole }), {
      username: cachedUser, role: cachedRole, token: "cached-token"
    }, { lifecycleEpoch: 7 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(loginPayload[3].preserveCommerceInteraction, expected);
  }
  assert.ok(bootPhases.some(([phase, payload]) => phase === "session_restore_started" && payload.hasToken === true));
  assert.ok(bootPhases.some(([phase, payload]) => phase === "session_restore_finished" && payload.outcome === "restored"));
  assert.match(source, /window\.WingaModules\.auth\.createSessionRuntimeModule = createSessionRuntimeModule/);
  assert.match(appSource, /window\.WingaModules\?\.auth\?\.createSessionRuntimeModule/);
  assert.match(appSource, /const rememberedSessionPromise = cachedSession\?\.username\s+\? window\.WingaDataLayer\.restoreSession\(\)\s+: Promise\.resolve\(null\);/);
  assert.doesNotMatch(appSource, /activeSessionRestoreToken/);
  assert.ok(
    buildSource.indexOf('"src/auth/session-runtime.js"') < buildSource.indexOf('"src/boot/lifecycle.js"'),
    "auth session runtime must be bundled before boot lifecycle/app boot"
  );
});

test("auth permissions reject stale roles until the session identity matches", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "auth", "permissions.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { auth: {} } }
  });
  vm.runInContext(source, context);

  let currentUser = "new-user";
  let currentSession = { username: "old-user", role: "seller" };
  const permissions = context.window.WingaModules.auth.createPermissionsHelpers({
    getCurrentSession: () => currentSession,
    getCurrentUser: () => currentUser,
    getCurrentView: () => "home",
    getMarketplaceUser: (username) => ({ username, role: "buyer" })
  });

  assert.equal(permissions.isAuthenticatedUser(), false);
  assert.equal(permissions.isSellerUser(), false);
  assert.equal(permissions.canUseSellerFeatures(), false);

  currentUser = "old-user";
  assert.equal(permissions.isAuthenticatedUser(), true);
  assert.equal(permissions.isSellerUser(), true);
  assert.equal(permissions.canUseSellerFeatures(), true);

  currentSession = { username: "old-user", role: "" };
  assert.equal(permissions.isBuyerUser(), true);
  assert.equal(permissions.canUseBuyerFeatures(), true);
  assert.equal(permissions.canUseSellerFeatures(), true);

  currentSession = { username: "old-user", role: "admin" };
  assert.equal(permissions.canUseBuyerFeatures(), false);
  assert.equal(permissions.canUseSellerFeatures(), false);
});

test("remote auth API client owns session restore and credentialed auth writes", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "auth-client.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.auth = window\.WingaModules\.api\.auth \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.auth\.createAuthApiClient = createAuthApiClient;/);
  assert.match(moduleSource, /let sessionRestoreController = null;/);
  assert.match(moduleSource, /function cancelSessionRestore\(reason = "auth_interaction"\)/);
  assert.match(moduleSource, /async function restoreSession\(\)/);
  assert.match(moduleSource, /sessionAdapter\.saveSession\?\.\(data\)/);
  assert.match(moduleSource, /sessionAdapter\.clearSession\?\.\(\)/);
  assert.match(moduleSource, /authFetchJson\(`\$\{baseUrl\}\/auth\/login`/);
  assert.match(moduleSource, /authFetchJson\(`\$\{baseUrl\}\/auth\/recovery\/request`/);
  assert.match(moduleSource, /authFetchJson\(`\$\{baseUrl\}\/auth\/recovery\/complete`/);
  assert.doesNotMatch(moduleSource, /authFetchJson\(`\$\{baseUrl\}\/auth\/recover-password`/);
  assert.match(moduleSource, /fetchJson\(`\$\{baseUrl\}\/users\/me\/profile`/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.auth\?\.createAuthApiClient/);
  assert.match(dataSource, /async restoreSession\(\) \{\s+return getAuthApiClient\(\)\.restoreSession\(\);/);
  assert.match(dataSource, /async login\(payload\) \{\s+return getAuthApiClient\(\)\.login\(payload\);/);
  assert.match(dataSource, /async requestPasswordRecovery\(payload\)/);
  assert.match(dataSource, /async completePasswordRecovery\(payload\)/);
  assert.match(appSource, /WingaDataLayer\.requestPasswordRecovery/);
  assert.match(appSource, /WingaDataLayer\.completePasswordRecovery/);
  assert.doesNotMatch(appSource, /WingaDataLayer\.recoverPassword\(/);
  assert.ok(buildSource.indexOf('"src/api/feed-state.js"') < buildSource.indexOf('"src/api/auth-client.js"'));
  assert.ok(buildSource.indexOf('"src/api/auth-client.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("video upload API client sends one idempotency key in the header and body", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "api", "products-client.js"), "utf8");
  const context = vm.createContext({ window: { WingaModules: {} } });
  vm.runInContext(source, context);
  let captured = null;
  const client = context.window.WingaModules.api.productActions.createProductsApiClient({
    baseUrl: "/api",
    createAuthHeaders: () => ({ "X-Test-Auth": "present" }),
    fetchJson: async (url, options) => {
      captured = { url, options };
      return { ok: true };
    }
  });
  const idempotencyKey = "video-operation-1234567890";
  await client.requestVideoUpload({
    name: "social.mp4", type: "video/mp4", size: 1048576,
    durationSeconds: 12, idempotencyKey
  });

  assert.equal(captured.url, "/api/media/videos/direct-upload");
  assert.equal(captured.options.headers["Idempotency-Key"], idempotencyKey);
  assert.equal(captured.options.headers["X-Test-Auth"], "present");
  assert.equal(JSON.parse(captured.options.body).idempotencyKey, idempotencyKey);
});

test("direct video upload route replays seller-scoped requests before creating provider media", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const routeStart = serverSource.indexOf('url.pathname === "/api/media/videos/direct-upload"');
  const routeEnd = serverSource.indexOf('url.pathname === "/api/media/videos/webhook"', routeStart);
  const routeSource = serverSource.slice(routeStart, routeEnd);

  assert.match(serverSource, /function normalizeVideoUploadIdempotencyKey/);
  assert.match(serverSource, /buildVideoUploadOperationId\(seller\.username, idempotencyKey\)/);
  assert.match(routeSource, /req\.headers\["idempotency-key"\]/);
  assert.ok(routeSource.indexOf("readVideoUploadIntentByUploadId") < routeSource.indexOf("createResumableUpload"));
  assert.match(routeSource, /video_upload_idempotency_conflict/);
  assert.match(routeSource, /const winner = await postgresStore\.readVideoUploadIntentByUploadId/);
  assert.match(routeSource, /directUpload = null/);
  assert.match(routeSource, /event: "video_upload_replayed"/);
});
test("video upload controller validates, uploads, polls, and exposes only ready media", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "video-upload.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  assert.match(source, /createVideoUploadController/);
  assert.match(source, /body\.append\("file", file, file\.name\)/);
  assert.match(source, /maxPollAttempts/);
  assert.match(source, /status === "ready"/);
  assert.match(source, /video_upload_cancelled/);
  assert.match(source, /provider: "cloudflare-stream"/);
  assert.match(source, /DEFAULT_TUS_CHUNK_BYTES = 5 \* 1024 \* 1024/);
  assert.match(source, /\[0, 1000, 3000, 5000, 10000, 20000, 30000\]/);
  assert.match(source, /xhr\.timeout = 10 \* 60 \* 1000/);
  assert.match(source, /durationSeconds = await readDuration/);
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  assert.match(serverSource, /fileSize > 200 \* 1024 \* 1024/);
  assert.match(serverSource, /createDirectUpload/);
  assert.match(serverSource, /video_upload_tus_fallback/);
  assert.match(buildSource, /"src\/marketplace\/video-upload\.js"/);
});
test("pending Reel status polling reconciles delayed Stream webhooks and preserves actionable errors", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const streamSource = fs.readFileSync(path.join(root, "backend", "cloudflare-stream.js"), "utf8");
  const reelSource = fs.readFileSync(path.join(root, "src", "marketplace", "photo-reel-ui.js"), "utf8");

  assert.match(serverSource, /async function reconcilePendingVideoUploadIntent/);
  assert.match(serverSource, /intent = await reconcilePendingVideoUploadIntent\(intent, seller\.username\)/);
  assert.match(streamSource, /async function readVideoDetails\(providerId\)/);
  assert.match(streamSource, /VIDEO_DETAILS_CACHE_TTL_MS = 5000/);
  assert.match(reelSource, /"video_processing_timeout", "video_binary_upload_failed"/);
  assert.match(reelSource, /\? "reel\.uploadFailed"/);
});
test("video upload policy accepts social video formats from any non-empty size through 5 GB", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "video-upload.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: {} },
    XMLHttpRequest: function XMLHttpRequest() {},
    FormData: function FormData() {}
  });
  vm.runInContext(source, context);
  const controller = context.window.WingaModules.marketplace.createVideoUploadController();
  assert.equal(controller.validateFile({ name: "clip.avi", type: "video/x-msvideo", size: 32 * 1024 }).name, "clip.avi");
  assert.equal(controller.validateFile({ name: "whatsapp.mp4", type: "video/vnd.whatsapp", size: 512 * 1024 }).name, "whatsapp.mp4");
  assert.equal(controller.validateFile({ name: "archive.mxf", type: "", size: 5 * 1024 * 1024 * 1024 }).name, "archive.mxf");
  assert.throws(() => controller.validateFile({ name: "empty.mp4", type: "video/mp4", size: 0 }), /must not be empty/);
  assert.throws(() => controller.validateFile({ name: "oversize.mp4", type: "video/mp4", size: 5 * 1024 * 1024 * 1024 + 1 }), /must not be empty/);
  assert.throws(() => controller.validateFile({ name: "payload.exe", type: "video/mp4", size: 2 * 1024 * 1024 }), /supported video file/);
});
test("video upload controller sends resumable TUS chunks with monotonic offsets", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "video-upload.js"), "utf8");
  const requests = [];
  class FakeXhr {
    constructor() {
      this.status = 204;
      this.headers = {};
      this.listeners = {};
      this.upload = { addEventListener: () => {} };
    }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    addEventListener(name, listener) { this.listeners[name] = listener; }
    getResponseHeader(name) { return name === "Upload-Offset" ? String(this.nextOffset || 0) : null; }
    send(body) {
      this.nextOffset = Number(this.headers["Upload-Offset"] || 0) + Number(body?.size || 0);
      requests.push({ method: this.method, headers: { ...this.headers }, size: Number(body?.size || 0) });
      queueMicrotask(() => this.listeners.load());
    }
    abort() { this.listeners.abort?.(); }
  }
  const context = vm.createContext({
    window: { WingaModules: {} },
    XMLHttpRequest: FakeXhr,
    FormData: function FormData() {},
    queueMicrotask
  });
  vm.runInContext(source, context);
  const fileSize = 6 * 1024 * 1024;
  const controller = context.window.WingaModules.marketplace.createVideoUploadController({
    requestVideoUpload: async () => ({ uploadProtocol: "tus", uploadUrl: "https://upload.example/tus", providerId: "provider-tus-1" }),
    readVideoUploadStatus: async () => ({ status: "ready", posterUrl: "https://video.example/poster.jpg", width: 1080, height: 1920, mimeType: "video/mp4" }),
    createXhr: () => new FakeXhr(),
    chunkBytes: 5 * 1024 * 1024
  });
  const media = await controller.start({
    name: "large.mp4",
    type: "video/mp4",
    size: fileSize,
    slice: (start, end) => ({ size: end - start })
  });
  const patches = requests.filter((request) => request.method === "PATCH");
  assert.equal(patches.length, 2);
  assert.equal(patches[0].headers["Upload-Offset"], "0");
  assert.equal(patches[1].headers["Upload-Offset"], String(5 * 1024 * 1024));
  assert.equal(patches[0].headers["Tus-Resumable"], "1.0.0");
  assert.equal(patches[0].headers["Content-Type"], "application/offset+octet-stream");
  assert.equal(media.providerId, "provider-tus-1");
  assert.equal(media.aspectRatio, 1080 / 1920);
  assert.equal(media.mimeType, "video/mp4");
});
test("video upload retry reuses its operation key and resumes duplicate TUS intent", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "video-upload.js"), "utf8");
  const requests = [];
  class FakeXhr {
    constructor() {
      this.status = 204;
      this.headers = {};
      this.listeners = {};
      this.upload = { addEventListener: () => {} };
    }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    addEventListener(name, listener) { this.listeners[name] = listener; }
    getResponseHeader(name) { return name === "Upload-Offset" ? String(this.nextOffset || 0) : null; }
    send(body) {
      this.nextOffset = Number(this.headers["Upload-Offset"] || 0) + Number(body?.size || 0);
      requests.push({ method: this.method, headers: { ...this.headers } });
      queueMicrotask(() => this.listeners.load());
    }
    abort() { this.listeners.abort?.(); }
  }
  const context = vm.createContext({
    window: { WingaModules: {} }, XMLHttpRequest: FakeXhr,
    FormData: function FormData() {}, queueMicrotask
  });
  vm.runInContext(source, context);
  const intentRequests = [];
  const controller = context.window.WingaModules.marketplace.createVideoUploadController({
    createOperationKey: () => "video-operation-stable-123456",
    requestVideoUpload: async (payload) => {
      intentRequests.push(payload);
      if (intentRequests.length === 1) throw new Error("response lost after request");
      return {
        uploadProtocol: "tus", uploadUrl: "https://upload.example/tus",
        providerId: "provider-tus-replay", status: "uploading", duplicate: true
      };
    },
    readVideoUploadStatus: async () => ({
      status: "ready", posterUrl: "https://video.example/poster.jpg",
      width: 1080, height: 1920, mimeType: "video/mp4"
    }),
    createXhr: () => new FakeXhr(),
    readDuration: async () => 12
  });
  const file = {
    name: "retry.mp4", type: "video/mp4", size: 1024 * 1024, lastModified: 42,
    slice: (start, end) => ({ size: end - start })
  };

  await assert.rejects(() => controller.start(file), /response lost/);
  const media = await controller.start(file);

  assert.equal(intentRequests.length, 2);
  assert.equal(intentRequests[0].idempotencyKey, "video-operation-stable-123456");
  assert.equal(intentRequests[1].idempotencyKey, intentRequests[0].idempotencyKey);
  assert.equal(requests[0].method, "HEAD");
  assert.equal(requests[1].method, "PATCH");
  assert.equal(media.providerId, "provider-tus-replay");
});
test("video upload processing can resume without uploading the binary twice", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "video-upload.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: {} },
    XMLHttpRequest: function XMLHttpRequest() {},
    FormData: function FormData() {}
  });
  vm.runInContext(source, context);
  const createController = context.window.WingaModules.marketplace.createVideoUploadController;
  let statusReads = 0;
  const states = [];
  const controller = createController({
    readVideoUploadStatus: async () => {
      statusReads += 1;
      return statusReads === 1
        ? { status: "processing" }
        : { status: "ready", posterUrl: "https://video.example/poster.jpg", duration: 12 };
    },
    delay: async () => {},
    maxPollAttempts: 2
  });

  const mediaItem = await controller.resume("provider-video-1", {
    onState: (state) => states.push(state)
  });

  assert.equal(statusReads, 2);
  assert.equal(mediaItem.providerId, "provider-video-1");
  assert.equal(mediaItem.status, "ready");
  assert.equal(states.at(-1).phase, "ready");
  assert.equal(states.at(-1).resumed, true);

  const transientController = createController({
    readVideoUploadStatus: async () => { throw new Error("temporary network failure"); },
    maxPollAttempts: 1
  });
  await assert.rejects(
    () => transientController.resume("provider-video-2"),
    (error) => error.retryable === true && error.providerId === "provider-video-2"
  );
});

test("admin product moderation exposes attached video evidence", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "admin", "controller.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const htmlSource = fs.readFileSync(path.join(root, "index.html"), "utf8");

  assert.match(source, /find\(\(item\) => item\?\.type === "video" && item\?\.providerId\)/);
  assert.match(source, /Video: \$\{videoItem\.status/);
  assert.match(source, /videoItem\.posterUrl \|\| videoItem\.thumbnailUrl/);
  assert.match(appSource, /resumeProductVideoProcessing/);
  assert.match(htmlSource, /id="product-video-retry"/);
});
test("remote product actions API client owns product writes and demand signals", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "products-client.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.productActions = window\.WingaModules\.api\.productActions \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.productActions\.createProductsApiClient = createProductsApiClient;/);
  assert.match(moduleSource, /async function requestVideoUpload\(file = \{\}\)/);
  assert.match(moduleSource, /\/media\/videos\/direct-upload/);
  assert.match(moduleSource, /fileSize: Number\(file\.size \|\| 0\)/);
  assert.match(moduleSource, /durationSeconds: Math\.max\(0, Number\(file\.durationSeconds \|\| 0\) \|\| 0\)/);
  assert.match(moduleSource, /uploadProtocol: "tus"/);
  assert.match(moduleSource, /productUploadTimeoutMs \|\| 180000/);
  assert.match(moduleSource, /async function readVideoUploadStatus\(providerId\)/);
  assert.match(dataSource, /async requestVideoUpload\(file\)/);
  assert.match(dataSource, /async readVideoUploadStatus\(providerId\)/);
  assert.match(appSource, /product_primary_category_sync_failed/);
  assert.match(appSource, /Promise\.resolve\(window\.WingaDataLayer\.updateUserPrimaryCategory\(currentUser, primaryCategory\)\)/);
  assert.match(moduleSource, /async function createProduct\(product\)/);
  assert.match(moduleSource, /async function updateProduct\(productId, payload\)/);
  assert.match(moduleSource, /async function deleteProduct\(productId\)/);
  assert.match(moduleSource, /async function updateProductAvailability\(productId, payload\)/);
  assert.match(moduleSource, /async function recordDemand\(productId, payload = \{\}\)/);
  assert.match(moduleSource, /sessionId: payload\.sessionId \|\| getAnonymousDemandSessionId\(\)/);
  assert.match(moduleSource, /async function moderateProduct\(productId, payload\)/);
  assert.match(moduleSource, /async function likeProduct\(productId, liked = true\)/);
  assert.match(moduleSource, /like\?liked=\$\{liked \? "true" : "false"\}/);
  assert.match(moduleSource, /async function trackProductView\(productId\)/);
  assert.match(moduleSource, /"X-Winga-Audience-Id": getAnonymousDemandSessionId\(\)/);
  assert.match(appSource, /function syncSavedProductLike\(productId, liked\)/);
  assert.match(appSource, /window\.WingaDataLayer\.likeProduct\(productId, liked\)/);
  assert.match(appSource, /product_like_sync_failed/);
  assert.match(appSource, /function trackView\(product\) \{\s+if \(!currentUser\) \{\s+return true;/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.productActions\?\.createProductsApiClient/);
  assert.match(dataSource, /async createProduct\(product\) \{\s+return getProductsApiClient\(\)\.createProduct\(product\);/);
  assert.match(dataSource, /async recordDemand\(productId, payload = \{\}\) \{\s+return getProductsApiClient\(\)\.recordDemand\(productId, payload\);/);
  assert.ok(buildSource.indexOf('"src/api/auth-client.js"') < buildSource.indexOf('"src/api/products-client.js"'));
  assert.ok(buildSource.indexOf('"src/api/products-client.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("video moderation is staff-scoped, durable, and backward compatible", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const dbSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");
  const migrationSource = fs.readFileSync(path.join(root, "backend", "migrations", "index.js"), "utf8");
  const adminClientSource = fs.readFileSync(path.join(root, "src", "api", "admin-client.js"), "utf8");
  const adminControllerSource = fs.readFileSync(path.join(root, "src", "admin", "controller.js"), "utf8");

  assert.match(migrationSource, /2026083004_video_moderation_lifecycle/);
  assert.match(migrationSource, /2026083102_video_direct_publish_default/);
  assert.match(migrationSource, /moderation_status TEXT NOT NULL DEFAULT 'approved'/);
  assert.match(dbSource, /'uploading', 'approved'/);
  assert.match(dbSource, /FOR UPDATE|UPDATE video_upload_intents/);
  assert.match(serverSource, /const isSafetyBlocked = intent\?\.moderationStatus === "rejected" \|\| intent\?\.safetyStatus === "blocked"/);
  assert.match(serverSource, /canModerateSession\(session\)/);
  assert.match(serverSource, /event: "product_video_moderated"/);
  assert.match(serverSource, /const isStaffPreview = Boolean\(/);
  assert.match(serverSource, /event: "product_video_review_opened"/);
  assert.match(adminClientSource, /async function loadAdminVideos/);
  assert.match(adminClientSource, /async function moderateAdminVideo/);
  assert.match(adminControllerSource, /data-admin-video-action/);
  assert.match(adminControllerSource, /"data-video-playback": "true"/);
  assert.match(adminControllerSource, /deps\.bindMediaInteractions\?\.\(panel\)/);
  assert.match(adminControllerSource, /loadAdminVideos\("pending"\)/);
});
test("remote communications API client owns messages notifications and realtime stream", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "communications-client.js"), "utf8");
  const productsActionsSource = fs.readFileSync(path.join(root, "src", "products", "actions.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.communications = window\.WingaModules\.api\.communications \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.communications\.createCommunicationsApiClient = createCommunicationsApiClient;/);
  assert.match(moduleSource, /async function loadMessages\(\)/);
  assert.match(moduleSource, /async function sendMessage\(payload\)/);
  assert.match(moduleSource, /async function markConversationRead\(payload\)/);
  assert.match(moduleSource, /async function loadConversationOffers\(withUser\)/);
  assert.match(moduleSource, /async function createConversationOffer\(withUser, payload, idempotencyKey\)/);
  assert.match(moduleSource, /async function transitionConversationOffer\(offerId, payload, idempotencyKey\)/);
  assert.match(moduleSource, /"Idempotency-Key": idempotencyKey/);
  assert.match(moduleSource, /async function loadNotifications\(\)/);
  assert.match(moduleSource, /async function markNotificationRead\(notificationId\)/);
  assert.match(moduleSource, /new EventSourceCtor\(`\$\{baseUrl\}\/messages\/stream`, \{ withCredentials: true \}\)/);
  assert.match(moduleSource, /handlers\.onConversationRead\?\.\(parseEvent\(event\)\)/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.communications\?\.createCommunicationsApiClient/);
  assert.match(dataSource, /async sendMessage\(payload\) \{\s+return getCommunicationsApiClient\(\)\.sendMessage\(payload\);/);
  assert.match(dataSource, /getCommunicationsApiClient\(\)\.loadConversationOffers\(withUser\)/);
  assert.match(dataSource, /getCommunicationsApiClient\(\)\.createConversationOffer\(withUser, payload, idempotencyKey\)/);
  assert.match(dataSource, /getCommunicationsApiClient\(\)\.transitionConversationOffer\(offerId, payload, idempotencyKey\)/);
  assert.match(dataSource, /async loadNotifications\(\) \{\s+assertPersonAccess\(\);/);
  assert.match(dataSource, /async markNotificationRead\(notificationId\) \{\s+assertPersonAccess\(\);/);
  assert.match(serverSource, /postgresStore\?\.readUserNotifications\s+\? await postgresStore\.readUserNotifications\(user\.username, \{ limit: 100 \}\)/);
  assert.match(serverSource, /ALLOWED_NOTIFICATION_TYPES = \["message", "request", "order", "offer", "follow", "content", "demand", "crypto-device-register", "crypto-device-approve", "crypto-device-revoke"\]/);
  assert.match(serverSource, /emitAuthorizedNotifications\(followerNotifications\)/);
  assert.match(serverSource, /BLOCK_FILTERED_NOTIFICATION_TYPES = new Set\(\["message", "request", "offer", "follow", "content", "demand"\]\)/);
  assert.match(serverSource, /readUserBlockRelationships\(actorUsername\)/);
  assert.match(productsActionsSource, /data-content-visibility="\$\{product\.id\}"/);
  assert.match(appSource, /setPublicContentVisibility\(contentType, product\.id, nextVisibility\)/);
  assert.match(appSource, /requestCurrentSurfaceRefresh\("content_visibility_updated"/);
  assert.match(dataSource, /openRealtimeChannel\(handlers = \{\}\) \{\s+return getCommunicationsApiClient\(\)\.openRealtimeChannel\(handlers\);/);
  assert.ok(buildSource.indexOf('"src/api/products-client.js"') < buildSource.indexOf('"src/api/communications-client.js"'));
  assert.ok(buildSource.indexOf('"src/api/communications-client.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("remote commerce API client owns promotions reviews and order writes", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "commerce-client.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.commerce = window\.WingaModules\.api\.commerce \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.commerce\.createCommerceApiClient = createCommerceApiClient;/);
  assert.match(moduleSource, /async function loadPromotions\(\)/);
  assert.match(moduleSource, /async function createPromotion\(payload\)/);
  assert.match(moduleSource, /async function reviewPromotion\(promotionId, payload\)/);
  assert.match(moduleSource, /async function disablePromotion\(promotionId\)/);
  assert.match(moduleSource, /async function loadReviews\(productId = ""\)/);
  assert.match(moduleSource, /async function createReview\(payload\)/);
  assert.match(moduleSource, /async function loadMyOrders\(\)/);
  assert.match(moduleSource, /async function createOrder\(payload\)/);
  assert.match(moduleSource, /async function updateOrderStatus\(orderId, payload\)/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.commerce\?\.createCommerceApiClient/);
  assert.match(dataSource, /async createPromotion\(payload\) \{\s+return getCommerceApiClient\(\)\.createPromotion\(payload\);/);
  assert.match(dataSource, /async createOrder\(payload\) \{\s+return getCommerceApiClient\(\)\.createOrder\(payload\);/);
  assert.ok(buildSource.indexOf('"src/api/communications-client.js"') < buildSource.indexOf('"src/api/commerce-client.js"'));
  assert.ok(buildSource.indexOf('"src/api/commerce-client.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("remote admin API client owns moderation reports and ops endpoints", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "admin-client.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.admin = window\.WingaModules\.api\.admin \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.admin\.createAdminApiClient = createAdminApiClient;/);
  assert.match(moduleSource, /async function loadAdminOpsSummary\(\)/);
  assert.match(moduleSource, /async function loadAdminUsers\(\)/);
  assert.match(moduleSource, /async function loadAdminProducts\(status = ""\)/);
  assert.match(moduleSource, /async function loadAdminOrders\(filters = \{\}\)/);
  assert.match(moduleSource, /async function loadPaymentReconciliations\(filters = \{\}\)/);
  assert.match(moduleSource, /async function updatePaymentReconciliation\(caseId, payload = \{\}\)/);
  assert.match(moduleSource, /async function createReport\(payload\)/);
  assert.match(moduleSource, /async function reviewReport\(reportId, payload\)/);
  assert.match(moduleSource, /async function updateAdminSettings\(payload\)/);
  assert.match(moduleSource, /async function reviewAdminMessage\(conversationId, payload = \{\}\)/);
  assert.match(moduleSource, /async function moderateUser\(username, payload\)/);
  assert.match(moduleSource, /async function loadModerationActions\(\)/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.admin\?\.createAdminApiClient/);
  assert.match(dataSource, /async loadAdminUsers\(\) \{\s+return getAdminApiClient\(\)\.loadAdminUsers\(\);/);
  assert.match(dataSource, /async loadPaymentReconciliations\(filters = \{\}\) \{\s+return getAdminApiClient\(\)\.loadPaymentReconciliations\(filters\);/);
  assert.match(dataSource, /async updatePaymentReconciliation\(caseId, payload = \{\}\) \{\s+return getAdminApiClient\(\)\.updatePaymentReconciliation\(caseId, payload\);/);
  assert.match(dataSource, /async moderateUser\(username, payload\) \{\s+return getAdminApiClient\(\)\.moderateUser\(username, payload\);/);
  assert.ok(buildSource.indexOf('"src/api/commerce-client.js"') < buildSource.indexOf('"src/api/admin-client.js"'));
  assert.ok(buildSource.indexOf('"src/api/admin-client.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("admin data tools module owns local message review summaries", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "admin-tools.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.adminTools = window\.WingaModules\.api\.adminTools \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.adminTools\.createAdminDataTools = createAdminDataTools;/);
  assert.match(moduleSource, /function summarizeAdminMessageThreads\(messages = \[\], users = \[\], reports = \[\]\)/);
  assert.match(moduleSource, /function buildAdminMessageReviewDetails\(messages = \[\], users = \[\], reports = \[\], conversationId = "", reason = "", reviewer = ""\)/);
  assert.match(moduleSource, /hasReportedContent: relatedReports\.length > 0/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.adminTools\?\.createAdminDataTools/);
  assert.match(dataSource, /function summarizeAdminMessageThreads\(messages = \[\], users = \[\], reports = \[\]\) \{\s+return getAdminDataTools\(\)\.summarizeAdminMessageThreads\(messages, users, reports\);/);
  assert.match(dataSource, /function buildAdminMessageReviewDetails\(messages = \[\], users = \[\], reports = \[\], conversationId = "", reason = "", reviewer = ""\) \{\s+return getAdminDataTools\(\)\.buildAdminMessageReviewDetails\(messages, users, reports, conversationId, reason, reviewer\);/);
  assert.ok(buildSource.indexOf('"src/api/intelligence-client.js"') < buildSource.indexOf('"src/api/admin-tools.js"'));
  assert.ok(buildSource.indexOf('"src/api/admin-tools.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("app settings tools module owns settings defaults and normalization", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "settings-tools.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { api: { settingsTools: {} } } }
  });
  vm.runInContext(moduleSource, context);
  const tools = context.window.WingaModules.api.settingsTools.createSettingsTools();

  assert.match(registrySource, /window\.WingaModules\.api\.settingsTools = window\.WingaModules\.api\.settingsTools \|\| \{\};/);
  assert.match(moduleSource, /const DEFAULT_APP_SETTINGS = Object\.freeze\(\{/);
  assert.match(moduleSource, /function normalizeAppSettings\(settings = \{\}\)/);
  assert.equal(tools.DEFAULT_APP_SETTINGS.sessionExpiryMinutes, 120);
  assert.equal(JSON.stringify(tools.normalizeAppSettings({
    heroSectionVisible: true,
    standaloneShowcaseVisible: true,
    splashScreenVisible: false,
    sessionExpiryMinutes: 5000,
    cachePolicy: "NETWORK-FIRST",
    requireExplicitSignOut: false,
    messageReviewRequiresReason: false,
    updatedAt: " now ",
    updatedBy: " admin "
  })), JSON.stringify({
    heroSectionVisible: true,
    standaloneShowcaseVisible: true,
    splashScreenVisible: false,
    sessionExpiryMinutes: 1440,
    cachePolicy: "network-first",
    requireExplicitSignOut: false,
    messageReviewRequiresReason: false,
    updatedAt: "now",
    updatedBy: "admin"
  }));
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.settingsTools\?\.createSettingsTools/);
  assert.match(dataSource, /function normalizeAppSettings\(settings = \{\}\) \{\s+return getSettingsTools\(\)\.normalizeAppSettings\(settings\);/);
  assert.ok(buildSource.indexOf('"src/api/admin-tools.js"') < buildSource.indexOf('"src/api/settings-tools.js"'));
  assert.ok(buildSource.indexOf('"src/api/settings-tools.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("storage tools module owns browser storage safety and JSON fallback", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "storage-tools.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const store = new Map();
  const context = vm.createContext({
    window: { WingaModules: { api: { storageTools: {} } } },
    localStorage: {
      getItem: (key) => store.get(key) || null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key)
    },
    JSON,
    String,
    Error
  });
  vm.runInContext(moduleSource, context);
  const tools = context.window.WingaModules.api.storageTools.createStorageTools();

  assert.match(registrySource, /window\.WingaModules\.api\.storageTools = window\.WingaModules\.api\.storageTools \|\| \{\};/);
  assert.match(moduleSource, /function setStorageOrThrow\(key, value, label = "data za Winga"\)/);
  assert.equal(tools.safeStorageSet("valid", JSON.stringify({ ok: true })), true);
  assert.equal(tools.readStoredJson("valid", null).ok, true);
  store.set("broken-json", "{");
  assert.deepEqual(tools.readStoredJson("broken-json", ["fallback"]), ["fallback"]);

  const quotaTools = context.window.WingaModules.api.storageTools.createStorageTools({
    getStorage: () => ({
      setItem: () => {
        const error = new Error("quota full");
        error.name = "QuotaExceededError";
        error.code = 22;
        throw error;
      }
    })
  });
  assert.equal(quotaTools.safeStorageSet("x", "y"), false);
  assert.throws(
    () => quotaTools.setStorageOrThrow("x", "y", "picha"),
    /picha zimezidi nafasi ya browser\/simu/
  );
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.storageTools\?\.createStorageTools/);
  assert.match(dataSource, /function readStoredJson\(key, fallbackValue\) \{\s+return getStorageTools\(\)\.readStoredJson\(key, fallbackValue\);/);
  assert.ok(buildSource.indexOf('"src/api/admin-tools.js"') < buildSource.indexOf('"src/api/storage-tools.js"'));
  assert.ok(buildSource.indexOf('"src/api/storage-tools.js"') < buildSource.indexOf('"src/api/settings-tools.js"'));
});

test("offline queue module owns retry-safe message queue behavior", async () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "offline-queue.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const store = new Map();
  const events = [];
  const context = vm.createContext({
    window: { WingaModules: { api: { offlineQueue: {} } } },
    globalThis: { navigator: { onLine: true } },
    Date,
    Math,
    JSON,
    String,
    Number,
    Array,
    Boolean,
    Error
  });
  vm.runInContext(moduleSource, context);
  const tools = context.window.WingaModules.api.offlineQueue.createOfflineQueueTools({
    queueKeyPrefix: "test-offline",
    readSession: () => ({ username: "seller_one" }),
    safeStorageGet: (key) => store.get(key) || null,
    safeStorageSet: (key, value) => {
      store.set(key, String(value));
      return true;
    },
    safeStorageRemove: (key) => store.delete(key),
    clone: (value) => JSON.parse(JSON.stringify(value)),
    getNavigator: () => ({ onLine: true }),
    dispatchEvent: (type, detail) => events.push({ type, detail })
  });

  assert.match(registrySource, /window\.WingaModules\.api\.offlineQueue = window\.WingaModules\.api\.offlineQueue \|\| \{\};/);
  assert.match(moduleSource, /function queueOfflineMessageAction\(payload, session = readSession\(\)\)/);
  assert.match(moduleSource, /async function flushOfflineActionQueue\(adapter = null, retryId = ""\)/);
  assert.equal(tools.getOfflineActionQueueStorageKey(), "test-offline:seller_one");

  const queuedMessage = await tools.queueOfflineMessageAction({
    receiverId: "buyer_one",
    message: "Nahitaji bidhaa hii"
  });
  assert.equal(queuedMessage.isQueued, true);
  assert.equal(JSON.parse(store.get("test-offline:seller_one")).length, 1);
  assert.equal(events[0].type, "winga:offline-actions-updated");

  const retryCount = await tools.flushOfflineActionQueue({
    sendMessage: async () => {
      throw new TypeError("Failed to fetch");
    }
  });
  const retryQueue = JSON.parse(store.get("test-offline:seller_one"));
  assert.equal(retryCount, 0);
  assert.equal(retryQueue.length, 1);
  assert.equal(retryQueue[0].attempts, 1);

  const flushedCount = await tools.flushOfflineActionQueue({
    sendMessage: async () => ({ id: "accepted-message" })
  });
  assert.equal(flushedCount, 1);
  assert.equal(store.has("test-offline:seller_one"), false);
  assert.equal(events.at(-1).type, "winga:offline-actions-flushed");
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.offlineQueue\?\.createOfflineQueueTools/);
  assert.match(dataSource, /function queueOfflineMessageAction\(payload, session = readStoredSession\(\)\) \{\s+return getOfflineQueueTools\(\)\.queueOfflineMessageAction\(payload, session\);/);
  assert.match(dataSource, /async function flushOfflineActionQueue\(adapter = null\) \{\s+return getOfflineQueueTools\(\)\.flushOfflineActionQueue\(adapter\);/);
  assert.ok(buildSource.indexOf('"src/api/storage-tools.js"') < buildSource.indexOf('"src/api/offline-queue.js"'));
  assert.ok(buildSource.indexOf('"src/api/offline-queue.js"') < buildSource.indexOf('"src/api/settings-tools.js"'));
});

test("remote intelligence API client owns fail-soft telemetry and search demand writes", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "intelligence-client.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api\.intelligence = window\.WingaModules\.api\.intelligence \|\| \{\};/);
  assert.match(moduleSource, /window\.WingaModules\.api\.intelligence\.createIntelligenceApiClient = createIntelligenceApiClient;/);
  assert.match(moduleSource, /async function logClientEvent\(event\)/);
  assert.match(moduleSource, /enableClientEventLogging === false/);
  assert.match(moduleSource, /Telemetry must never block the marketplace path/);
  assert.match(moduleSource, /async function submitSearchDemandEvents\(events = \[\]\)/);
  assert.match(moduleSource, /events\.filter\(Boolean\)\.slice\(-25\)/);
  assert.match(moduleSource, /error: error\?\.message \|\| "search-demand unavailable"/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.intelligence\?\.createIntelligenceApiClient/);
  assert.match(dataSource, /async logClientEvent\(event\) \{\s+return getIntelligenceApiClient\(\)\.logClientEvent\(event\);/);
  assert.match(dataSource, /async submitSearchDemandEvents\(events = \[\]\) \{\s+return getIntelligenceApiClient\(\)\.submitSearchDemandEvents\(events\);/);
  assert.ok(buildSource.indexOf('"src/api/admin-client.js"') < buildSource.indexOf('"src/api/intelligence-client.js"'));
  assert.ok(buildSource.indexOf('"src/api/intelligence-client.js"') < buildSource.indexOf('"src/config/categories.js"'));
});

test("home feed records one fail-open commerce exposure only after visibility threshold", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const intelligenceSource = fs.readFileSync(path.join(root, "src", "api", "intelligence-client.js"), "utf8");
  const analyticsUiSource = fs.readFileSync(path.join(root, "src", "admin", "ui.js"), "utf8");

  assert.match(appSource, /const PRODUCT_CARD_VISIBILITY_THRESHOLD = 0\.66;/);
  assert.match(appSource, /exposureRecorded: false/);
  assert.match(appSource, /if \(!state\.exposureRecorded\) \{\s+state\.exposureRecorded = true;/);
  assert.match(appSource, /reportClientEvent\("info", "feed_exposure"/);
  assert.match(appSource, /opportunityId: product\?\.opportunityId \|\| ""/);
  assert.match(appSource, /supplyResponseId: product\?\.supplyResponseId \|\| ""/);
  assert.match(appSource, /function queueBuyerRediscoveryDescriptor\(items, options = \{\}\)/);
  assert.match(appSource, /source: "commerce-rediscovery"/);
  assert.match(appSource, /scheduleBuyerRediscoveryHydration\("products_hydrated"\)/);
  assert.match(dataSource, /async loadRediscoveryProducts\(options = \{\}\) \{\s+ensureAdapter\(\);/);
  assert.match(dataSource, /\/feed\/rediscovery\?limit=\$\{limit\}/);
  assert.match(dataSource, /"X-Winga-Audience-Id": getAnonymousDemandSessionId\(\)/);
  assert.match(appSource, /entry\.isIntersecting && entry\.intersectionRatio >= PRODUCT_CARD_VISIBILITY_THRESHOLD/);
  assert.match(dataSource, /getAnonymousDemandSessionId\(\) \{/);
  assert.match(intelligenceSource, /Telemetry must never block the marketplace path/);
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  assert.match(serverSource, /if \(eventName !== "feed_exposure"\) \{\s+intelligencePlatform\.ingestClientEvent/);
  assert.match(serverSource, /if \(eventName === "feed_exposure" && postgresStore\?\.recordFeedExposure\)/);
  assert.match(serverSource, /url\.pathname === "\/api\/feed\/rediscovery"/);
  assert.match(serverSource, /Buyer rediscovery failed open/);
  assert.match(serverSource, /getOpportunityDecisionMatch\(url\.pathname\)/);
  assert.match(serverSource, /postgresStore\.recordSellerOpportunityDecision/);
  assert.match(dataSource, /async dismissSellerOpportunity\(opportunityId\)/);
  assert.match(dataSource, /actionType: "dismiss"/);
  assert.match(analyticsUiSource, /commerceOpportunity\.createSupply/);
  assert.match(analyticsUiSource, /onSellerOpportunityAction\?\.\("create", opportunity\)/);
  assert.match(appSource, /productPayload\.opportunityId = activeSellerOpportunityAttribution\.opportunityId/);
  assert.match(appSource, /activeSellerOpportunityAttribution = null/);
});

test("production configuration delivers batched telemetry and preserves its kill switch", async () => {
  const root = path.resolve(__dirname, "..");
  const configSource = fs.readFileSync(path.join(root, "winga-config.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "intelligence-client.js"), "utf8");
  const observabilitySource = fs.readFileSync(path.join(root, "src", "monitoring", "observability.js"), "utf8");
  for (const hostname of ["wingamarket.com", "www.wingamarket.com", "localhost"]) {
    const requests = [];
    const location = { protocol: "https:", hostname };
    const context = vm.createContext({
      location, console,
      window: { location, WingaModules: { monitoring: {} } }
    });
    vm.runInContext(configSource, context);
    vm.runInContext(moduleSource, context);
    vm.runInContext(observabilitySource, context);
    const config = context.window.WINGA_CONFIG;
    assert.equal(config.enableClientEventLogging, true, hostname);
    if (hostname !== "localhost") assert.equal(config.apiBaseUrl, "/api");
    const client = context.window.WingaModules.api.intelligence.createIntelligenceApiClient({
      baseUrl: config.apiBaseUrl,
      getConfig: () => config,
      fetchJson: async (url, options) => { requests.push({ url, options }); return { ok: true }; },
      schedule: () => 1,
      cancelSchedule: () => {}
    });
    const reporter = context.window.WingaModules.monitoring.createObservabilityModule({
      emitClientEvent: event => client.logClientEvent(event),
      shouldLogToConsole: () => false
    });
    reporter.reportEvent("info", "deep_link_product_opened", "Product opened", { productId: "test-product" });
    assert.equal(requests.length, 0, "collection must not block on an immediate request");
    await client.flushClientEvents();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, config.apiBaseUrl + "/client-events");
    assert.equal(requests[0].options.method, "POST");
    assert.equal(JSON.parse(requests[0].options.body).events[0].event, "deep_link_product_opened");

    await client.logClientEvent({ level: "info", event: "product_viewed" });
    config.enableClientEventLogging = false;
    await client.flushClientEvents();
    await client.logClientEvent({ level: "error", event: "video_error" });
    assert.equal(requests.length, 1, "disabling logging drops pending events and prevents new requests");
    config.enableClientEventLogging = true;
    await client.flushClientEvents();
    assert.equal(requests.length, 1, "disabled events are not replayed after re-enabling");
  }
  const disabled = vm.createContext({ window: {
    location: { protocol: "https:", hostname: "wingamarket.com" },
    __WINGA_CONFIG_OVERRIDE__: { enableClientEventLogging: false }
  } });
  vm.runInContext(configSource, disabled);
  assert.equal(disabled.window.WINGA_CONFIG.enableClientEventLogging, false);
});

test("production telemetry does not enable noisy Home scroll diagnostics", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "..", "app.js"), "utf8");
  const controller = source.match(/function shouldLogHomeInfiniteDiagnostics\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(controller);
  for (const [production, debug, enabled, expected] of [
    [true, false, true, false], [true, true, true, true],
    [false, false, true, true], [false, true, false, false]
  ]) {
    const context = vm.createContext({
      window: { WINGA_CONFIG: { enableClientEventLogging: enabled } },
      isProductionClientRuntime: () => production,
      isExperienceMetricDebugEnabled: () => debug
    });
    vm.runInContext(controller, context);
    assert.equal(vm.runInContext("shouldLogHomeInfiniteDiagnostics()", context), expected);
  }
});

test("video measurement sessions do not suppress adjacent products or replay completions", () => {
  const root = path.resolve(__dirname, "..");
  const playback = fs.readFileSync(path.join(root, "src/marketplace/video-playback.js"), "utf8");
  const start = playback.indexOf("    function getMetricContext(");
  const end = playback.indexOf("    function emitVideoMetric(", start);
  assert.ok(start >= 0 && end > start);
  const delivered = [];
  let timestamp = 100000;
  const context = vm.createContext({
    window: { WingaModules: { monitoring: {} } }, console,
    targetWindow: { crypto: require("node:crypto") }
  });
  vm.runInContext(playback.slice(start, end), context);
  vm.runInContext(fs.readFileSync(path.join(root, "src/monitoring/observability.js"), "utf8"), context);
  const reporter = context.window.WingaModules.monitoring.createObservabilityModule({
    now: () => timestamp, shouldLogToConsole: () => false,
    emitClientEvent: event => { delivered.push(event); return Promise.resolve(); }
  });
  const stateA = {}, stateB = {};
  const metric = (id, state, event) => context.getMetricContext({
    dataset: {}, closest: () => ({ dataset: { openProduct: id } })
  }, state, { event });
  const send = detail => reporter.reportEvent("info", detail.event, "Video metric", detail);
  const first = metric("a", stateA, "video_playback_started");
  send(first);
  timestamp += 1000;
  const second = metric("b", stateB, "video_playback_started");
  send(second);
  send(metric("b", stateB, "video_complete"));
  send(metric("b", stateB, "video_complete"));
  send(first);
  assert.equal(delivered.length, 4, "distinct playback events survive cooldown; exact retransmission is deduplicated");
  assert.notEqual(first.playbackSessionId, second.playbackSessionId);
  assert.equal(delivered[2].context.playbackSessionId, second.playbackSessionId);
  assert.equal(delivered[3].context.playbackSessionId, second.playbackSessionId);
  assert.equal(second.measurementVersion, "video-session-v2");
  assert.notEqual(metric("b", {}, "video_playback_started").playbackSessionId, second.playbackSessionId);
});

test("intelligence client batches video telemetry without blocking marketplace work", async () => {
  const root = path.resolve(__dirname, "..");
  const moduleSource = fs.readFileSync(path.join(root, "src", "api", "intelligence-client.js"), "utf8");
  const scheduled = [];
  const lifecycleHandlers = new Map();
  const requests = [];
  let failNextRequest = false;
  const context = vm.createContext({
    window: { WingaModules: { api: { intelligence: {} } } }
  });
  vm.runInContext(moduleSource, context);
  const client = context.window.WingaModules.api.intelligence.createIntelligenceApiClient({
    baseUrl: "/api",
    fetchJson: async (url, options) => {
      requests.push({ url, options });
      if (failNextRequest) {
        failNextRequest = false;
        throw new Error("telemetry unavailable");
      }
      return { ok: true };
    },
    getConfig: () => ({ enableClientEventLogging: true }),
    schedule: (callback) => {
      scheduled.push(callback);
      return callback;
    },
    cancelSchedule: (callback) => {
      const index = scheduled.indexOf(callback);
      if (index >= 0) scheduled.splice(index, 1);
    },
    lifecycleTarget: {
      addEventListener: (name, handler) => lifecycleHandlers.set(name, handler)
    },
    maxClientEventBatchSize: 2,
    maxBufferedClientEvents: 4,
    clientEventFlushDelayMs: 500
  });

  await client.logClientEvent({ level: "info", event: "video_impression" });
  assert.equal(requests.length, 0);
  assert.equal(scheduled.length, 1);

  await client.logClientEvent({ level: "info", event: "video_play" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/client-events");
  assert.equal(JSON.parse(requests[0].options.body).events.length, 2);
  assert.equal(requests[0].options.keepalive, false);

  await client.logClientEvent({ level: "info", event: "video_pause" });
  await client.flushClientEvents({ keepalive: true });
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[1].options.body).events[0].event, "video_pause");
  assert.equal(requests[1].options.keepalive, true);
  assert.equal(typeof lifecycleHandlers.get("pagehide"), "function");

  failNextRequest = true;
  const failOpenResult = await client.logClientEvent({ level: "error", event: "video_error" });
  assert.equal(failOpenResult, null);
  assert.equal(requests.length, 3);
});

test("boot lifecycle module owns lifecycle epoch and boot target helpers", () => {
  const root = path.resolve(__dirname, "..");
  const lifecycleSource = fs.readFileSync(path.join(root, "src", "boot", "lifecycle.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { boot: {} } }
  });
  vm.runInContext(lifecycleSource, context);
  const lifecycleState = {};
  const lifecycle = context.window.WingaModules.boot.createLifecycleModule({
    getState: () => lifecycleState,
    isStaffRole: (role) => role === "admin"
  });

  const firstEpoch = lifecycle.beginLifecycleEpoch("boot");
  const secondEpoch = lifecycle.beginLifecycleEpoch("runtime");

  assert.equal(firstEpoch, 1);
  assert.equal(secondEpoch, 2);
  assert.equal(lifecycleState.activeKind, "runtime");
  assert.equal(lifecycle.isLifecycleEpochCurrent(firstEpoch), false);
  assert.equal(lifecycle.isLifecycleEpochCurrent(secondEpoch), true);
  const ephemeralOptions = lifecycle.getEphemeralLifecycleViewOptions({ reason: "test" });
  assert.equal(ephemeralOptions.persist, false);
  assert.equal(ephemeralOptions.syncHistory, false);
  assert.equal(ephemeralOptions.reason, "test");
  assert.equal(lifecycle.getBootTargetView({ role: "admin" }), "admin");
  assert.equal(lifecycle.getBootTargetView({ role: "seller" }), "home");
  const localStore = new Map();
  const installState = { deferredPrompt: null, installed: false, initialized: false };
  const pwa = context.window.WingaModules.boot.createPwaLifecycleModule({
    getWindow: () => ({
      matchMedia: (query) => ({ matches: query.includes("standalone"), addEventListener: () => {} }),
      navigator: {},
      localStorage: {
        getItem: (key) => localStore.get(key) || "",
        setItem: (key, value) => localStore.set(key, String(value)),
        removeItem: (key) => localStore.delete(key)
      }
    }),
    getNavigator: () => ({ serviceWorker: {} }),
    getDocument: () => ({ getElementById: () => null, createElement: () => ({ setAttribute: () => {} }), body: { appendChild: () => {} } }),
    getInstallState: () => installState,
    getUpdateBannerState: () => ({ visibleVersion: "" }),
    updateDismissStorageKey: "test-dismiss-key"
  });
  assert.equal(pwa.isStandaloneDisplayMode(), true);
  assert.equal(pwa.getPwaInstallButtonLabel(), "Open app");
  pwa.saveDismissedUpdateBannerVersion("20260707");
  assert.equal(pwa.getDismissedUpdateBannerVersion(), "20260707");
  pwa.saveDismissedUpdateBannerVersion("");
  assert.equal(pwa.getDismissedUpdateBannerVersion(), "");
  assert.match(registrySource, /window\.WingaModules\.boot = window\.WingaModules\.boot \|\| \{\};/);
  assert.match(lifecycleSource, /window\.WingaModules\.boot\.createLifecycleModule = createLifecycleModule;/);
  assert.match(lifecycleSource, /window\.WingaModules\.boot\.createPwaLifecycleModule = createPwaLifecycleModule;/);
  assert.match(appSource, /window\.WingaModules\?\.boot\?\.createLifecycleModule/);
  assert.match(appSource, /window\.WingaModules\?\.boot\?\.createPwaLifecycleModule/);
  assert.match(appSource, /function initializePwaInstallExperience\(\) \{\s+getPwaLifecycleTools\(\)\.initializePwaInstallExperience\(\);/);
  assert.doesNotMatch(appSource, /lifecycleRuntimeState\.epoch = nextEpoch/);
  assert.ok(
    buildSource.indexOf('"src/boot/lifecycle.js"') < buildSource.indexOf('"src/monitoring/performance.js"'),
    "boot lifecycle module must be bundled before app boot"
  );
});

test("mobile Home header enforces FULL, SEARCH_ONLY, and HIDDEN states while restoring directional bottom navigation", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "navigation", "chrome.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");
  const classes = new Set();
  const attributes = new Map();
  const events = [];
  const element = {
    style: { display: "block" },
    setAttribute(name, value) { attributes.set(name, value); }
  };
  const targetWindow = {
    innerWidth: 390,
    scrollY: 200,
    visualViewport: null,
    WingaModules: { navigation: {} },
    addEventListener() {}
  };
  const context = vm.createContext({
    window: targetWindow,
    document: {
      body: {
        classList: {
          contains(name) { return classes.has(name); },
          toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); }
        }
      }
    },
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {}
  });
  vm.runInContext(source, context);
  const uiState = {
    mobileHeaderState: "FULL",
    mobileHeaderHidden: false,
    mobileHeaderLastScrollY: 200,
    mobileHeaderDirection: 0,
    mobileHeaderDirectionAccumulator: 0
  };
  const chrome = targetWindow.WingaModules.navigation.createNavigationChromeModule({
    isAuthenticatedUser: () => true,
    canUseSellerFeatures: () => false,
    isStaffUser: () => false,
    getCurrentView: () => "home",
    getEditingProductId: () => "",
    getAppContainer: () => element,
    getTopBar: () => element,
    getBottomNav: () => element,
    getPostProductFab: () => null,
    getViewHomeBackButton: () => null,
    getAuthContainer: () => ({ style: { display: "none" } }),
    getUiRuntimeState: () => uiState,
    getSearchRuntimeState: () => ({ isInputFocused: false, isMobileSearchOpen: false, isMobileCategoryOpen: false }),
    getProfileRuntimeState: () => ({ isHeaderUserMenuOpen: false }),
    getChatUiState: () => ({ isContextOpen: false }),
    reportEvent: (_level, eventName) => events.push(eventName)
  });

  targetWindow.scrollY = 0;
  uiState.mobileHeaderLastScrollY = 0;
  chrome.setMobileHeaderState("FULL", { force: true });
  targetWindow.scrollY = 3;
  chrome.syncMobileHeaderVisibility();
  assert.equal(uiState.mobileHeaderState, "HIDDEN", "FULL must disappear immediately after the 2px top boundary");
  assert.equal(classes.has("mobile-bottom-nav-hidden"), true, "moving deeper must hide the bottom navigation");
  targetWindow.scrollY = 200;
  uiState.mobileHeaderLastScrollY = 200;
  chrome.setMobileHeaderHidden(true);
  chrome.setMobileHeaderHidden(true, { force: true });
  uiState.mobileHeaderLastScrollY = 720;
  targetWindow.scrollY = 718;
  chrome.syncMobileHeaderVisibility();
  assert.equal(uiState.mobileHeaderHidden, true, "tiny upward movement must not reveal mobile chrome");
  targetWindow.scrollY = 721;
  chrome.syncMobileHeaderVisibility();
  assert.equal(uiState.mobileHeaderHidden, true, "rapid direction reversal must keep mobile chrome stable");
  targetWindow.scrollY = 717;
  chrome.syncMobileHeaderVisibility();
  assert.equal(uiState.mobileHeaderState, "SEARCH_ONLY", "an intentional upward movement must reveal only search");
  assert.equal(classes.has("mobile-bottom-nav-hidden"), false, "reversing upward must restore the bottom navigation");
  chrome.setMobileHeaderState("FULL");
  assert.equal(uiState.mobileHeaderState, "SEARCH_ONLY", "FULL must be impossible away from the absolute top");
  targetWindow.scrollY = 0;
  chrome.syncMobileHeaderVisibility();

  assert.equal(uiState.mobileHeaderState, "FULL");
  assert.deepEqual(events, ["header_hidden_on_scroll", "header_search_revealed_on_scroll", "header_full_restored_on_scroll"]);
  assert.equal(attributes.get("data-mobile-header-state"), "full");
  assert.equal(attributes.get("data-mobile-nav-state"), "visible");
  assert.equal(classes.has("mobile-bottom-nav-hidden"), false);
  assert.match(source, /mobileHeaderFullHeight[\s\S]*stableTopBarHeight/);
  assert.match(styleSource, /#bottom-nav\{[\s\S]*padding:7px max\(4px, env\(safe-area-inset-right\)\) max\(7px, env\(safe-area-inset-bottom\)\) max\(4px, env\(safe-area-inset-left\)\);/);
  assert.match(styleSource, /body\.mobile-header-search-only #top-bar\{[\s\S]*min-height:52px;[\s\S]*backdrop-filter:blur\(14px\);/);
  assert.match(styleSource, /body\.mobile-header-search-only #top-bar\.has-business-tools:not\(\.search-engaged\) > #mobile-category-shell\{[\s\S]*display:none !important;/);
});
test("app boot helpers avoid duplicate hoisted declarations", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const navigationChromeSource = fs.readFileSync(path.join(root, "src", "navigation", "chrome.js"), "utf8");
  const viewportDeclarations = appSource.match(/function getViewportWidth\(/g) || [];
  const pruneDeclarations = appSource.match(/function pruneTimestampRegistry\(/g) || [];

  assert.equal(viewportDeclarations.length, 1);
  assert.equal(pruneDeclarations.length, 1);
  assert.match(appSource, /let cachedViewportWidth = Math\.max\(0, Number\(window\.innerWidth \|\| 0\)\);/);
  assert.match(appSource, /function getViewportWidth\(\) \{\s+return Math\.max\(0, Number\(cachedViewportWidth \|\| window\.innerWidth \|\| 0\)\);/);
  const viewportWidthSource = appSource.slice(
    appSource.indexOf("function getViewportWidth()"),
    appSource.indexOf("function getClientLayoutMode()")
  );
  assert.doesNotMatch(viewportWidthSource, /document\.documentElement\?\.clientWidth/);
  assert.match(navigationChromeSource, /let cachedViewportWidth = Math\.max\(0, Number\(window\.innerWidth \|\| 0\)\);/);
  assert.match(navigationChromeSource, /window\.visualViewport\?\.addEventListener\?\.\("resize", scheduleViewportWidthCacheRefresh, \{ passive: true \}\);/);
  assert.doesNotMatch(navigationChromeSource, /document\.documentElement\?\.clientWidth/);
  assert.match(appSource, /afterNextPaint\(\(\) => \{\s+scheduleIdleBackgroundWork\(\(\) => beginStartupVisibilityMeasurement\("overlay_hidden"\), 120\);/);
  const hideBootOverlaySource = appSource.slice(
    appSource.indexOf("function hideBootOverlayImmediately()"),
    appSource.indexOf("function hasVisibleStartupFeedMedia")
  );
  assert.doesNotMatch(hideBootOverlaySource, /style\.display = "none"/);
});

test("notification permission module owns prompt state and cooldown logic", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "notifications", "permission.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const localStore = new Map();
  const elements = new Map();
  const notifications = [];
  const events = [];
  const makeElement = (tag) => {
    const node = {
      tag,
      id: "",
      className: "",
      textContent: "",
      dataset: {},
      children: [],
      listeners: {},
      setAttribute(name, value) {
        if (name === "id") {
          this.id = String(value);
          elements.set(this.id, this);
        }
        this[name] = String(value);
      },
      append(...items) {
        this.children.push(...items);
      },
      appendChild(child) {
        this.children.push(child);
        if (child.id) elements.set(child.id, child);
      },
      replaceChildren(...items) {
        this.children = items;
      },
      querySelector(selector) {
        const attr = selector.match(/\[([^=]+)="([^"]+)"\]/);
        if (!attr) return null;
        const [name, value] = [attr[1], attr[2]];
        const stack = [...this.children];
        while (stack.length) {
          const current = stack.shift();
          if (current?.[name] === value || current?.attributes?.[name] === value) return current;
          stack.push(...(current?.children || []));
        }
        return null;
      },
      addEventListener(type, handler) {
        this.listeners[type] = handler;
      },
      attributes: {}
    };
    return node;
  };
  const documentStub = {
    body: makeElement("body"),
    createElement: makeElement,
    getElementById: (id) => elements.get(id) || null
  };
  let permission = "default";
  const context = vm.createContext({
    window: {
      WingaModules: { notifications: {} },
      Notification: {
        get permission() {
          return permission;
        },
        requestPermission: async () => {
          permission = "granted";
          return permission;
        }
      },
      localStorage: {
        getItem: (key) => localStore.get(key) || "",
        setItem: (key, value) => localStore.set(key, String(value)),
        removeItem: (key) => localStore.delete(key)
      }
    },
    Date,
    JSON,
    Math,
    Object,
    Number,
    String,
    Boolean,
    Array,
    Set
  });
  vm.runInContext(source, context);
  const module = context.window.WingaModules.notifications.createNotificationPermissionModule({
    getWindow: () => context.window,
    getDocument: () => documentStub,
    storageKey: "test-notification-permission",
    promptCooldownMs: 60_000,
    allowedTriggers: new Set(["message", "order"]),
    createElement: (tag, options = {}) => {
      const node = makeElement(tag);
      node.className = options.className || "";
      node.textContent = options.textContent || "";
      node.attributes = options.attributes || {};
      Object.entries(options.attributes || {}).forEach(([key, value]) => node.setAttribute(key, value));
      return node;
    },
    showInAppNotification: (notification) => notifications.push(notification),
    renderCurrentView: () => events.push("render"),
    reportClientEvent: (...args) => events.push(args),
    translate: (key, _variables, fallbackText) => ({
      "notification.statusEnabled": "Localized enabled",
      "notification.promptTitle": "Localized prompt"
    })[key] || fallbackText
  });

  assert.equal(module.normalizeNotificationPermissionStatus("bad"), "not_asked");
  assert.equal(module.shouldShowNotificationPermissionPrompt("message"), true);
  assert.equal(module.showNotificationPermissionPrompt("message"), true);
  assert.equal(module.shouldShowNotificationPermissionPrompt("message"), false);
  const rootNode = elements.get("notification-permission-root");
  assert.equal(rootNode.dataset.visible, "true");
  const enableButton = rootNode.querySelector('[data-notification-permission-enable="true"]');
  assert.ok(enableButton);
  return module.requestBrowserNotificationPermission().then((permissionResult) => {
    assert.equal(permissionResult, "granted");
    module.updateNotificationPermissionState({ status: "allowed" });
    assert.equal(module.getNotificationPermissionState().status, "allowed");
    assert.equal(module.getNotificationPermissionStatusLabel(), "Localized enabled");
    assert.match(registrySource, /window\.WingaModules\.notifications = window\.WingaModules\.notifications \|\| \{\};/);
    assert.match(source, /window\.WingaModules\.notifications\.createNotificationPermissionModule = createNotificationPermissionModule;/);
    assert.match(appSource, /window\.WingaModules\?\.notifications\?\.createNotificationPermissionModule/);
    assert.match(appSource, /translate: translateUi/);
    assert.match(source, /notification\.blockedPromptBody/);
    assert.match(source, /notification\.maybeLaterBody/);
    assert.match(appSource, /function maybePromptNotificationPermission\(trigger = "message", options = \{\}\) \{\s+return getNotificationPermissionTools\(\)\.maybePromptNotificationPermission\(trigger, options\);/);
    assert.ok(
      buildSource.indexOf('"src/notifications/permission.js"') < buildSource.indexOf('"src/monitoring/performance.js"'),
      "notification permission module must be bundled before app boot"
    );
  });
});

test("home pagination retries safely, cancels stale work, and commits pages transactionally", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "worker.js"), "utf8");
  const backendSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const continuationSource = fs.readFileSync(path.join(root, "src", "marketplace", "continuation.js"), "utf8");
  const productApiSource = fs.readFileSync(path.join(root, "src", "api", "products.js"), "utf8");
  const feedStateSource = fs.readFileSync(path.join(root, "src", "api", "feed-state.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");

  assert.match(appSource, /const HOME_LOAD_MORE_MAX_ATTEMPTS = 3;/);
  assert.match(appSource, /function loadHomeFeedPageWithRetry\(loadPage, options = \{\}\)/);
  assert.match(appSource, /loadMoreAbortController = abortController/);
  assert.match(appSource, /signal: abortController\?\.signal/);
  assert.match(appSource, /setHomeFeedLoadMoreState\("success-products"/);
  assert.match(appSource, /setHomeFeedLoadMoreState\("success-empty"/);
  assert.match(appSource, /setHomeFeedLoadMoreState\("error"/);
  assert.match(appSource, /cancelHomeFeedLoadMore\("view_changed"\)/);
  assert.match(appSource, /cancelHomeFeedLoadMore\("document_hidden"\)/);
  assert.match(appSource, /const CONTINUATION_MEDIA_PENDING_HARD_TIMEOUT_MS = 1200;/);
  assert.match(appSource, /const HOME_CONTINUOUS_PRESSURE_BOUNDED_WAIT_MS = 900;/);
  assert.match(appSource, /function shouldDeferHomeContinuousHydration\(anchor, scope = productsContainer \|\| document\)/);
  assert.match(appSource, /resumeRetainedHomeFeedSurface,/);
  assert.match(appSource, /refreshHomeInfiniteScrollSentinels\(productsContainer\);/);
  assert.match(appSource, /scheduleHomeBackgroundRunwayWarmup\(anchor,/);
  assert.match(continuationSource, /sentinelObserver: null,/);
  assert.match(appSource, /function releaseStaleContinuationMediaPending\(scope = document, maxAgeMs = CONTINUATION_MEDIA_PENDING_HARD_TIMEOUT_MS\)/);
  assert.match(appSource, /if \(requireLoaded && waitedMs >= Math\.max\(maxWaitMs, CONTINUATION_MEDIA_PENDING_HARD_TIMEOUT_MS\)\)/);
  assert.match(appSource, /logHomeInfiniteDiagnostic\("hydrate_gate"/);
  assert.match(appSource, /logHomeInfiniteDiagnostic\("sentinel_trigger"/);
  assert.match(appSource, /logHomeInfiniteDiagnostic\("backend_append_result"/);
  assert.match(appSource, /return Boolean\(window\.WINGA_CONFIG\?\.enableClientEventLogging\)\s*&& \(!isProductionClientRuntime\(\) \|\| isExperienceMetricDebugEnabled\(\)\);/);
  assert.match(buildSource, /"src\/marketplace\/continuation\.js"/);
  assert.match(registrySource, /window\.WingaModules\.api\.products = window\.WingaModules\.api\.products \|\| \{\};/);
  assert.match(registrySource, /window\.WingaModules\.api\.feedState = window\.WingaModules\.api\.feedState \|\| \{\};/);
  assert.match(productApiSource, /window\.WingaModules\.api\.products\.createProductApiTools = createProductApiTools;/);
  assert.match(feedStateSource, /window\.WingaModules\.api\.feedState\.createProductFeedStateTools = createProductFeedStateTools;/);
  assert.match(productApiSource, /function normalizeProductPageResponse\(payload, options = \{\}, mapProduct = \(product\) => product\)/);
  assert.match(productApiSource, /function mergeUniqueProducts\(existingProducts = \[\], incomingProducts = \[\]\)/);
  assert.match(productApiSource, /function filterProductsForQuery\(products = \[\], options = \{\}\)/);
  assert.match(feedStateSource, /function applyLoadedProductPageToState\(loadedProducts, options = \{\}\)/);
  assert.match(feedStateSource, /function getNextProductsPageOptions\(\)/);
  assert.match(workerSource, /window\.__WINGA_BIG_PIPE_INITIAL_PAGE__ =/);
  assert.match(workerSource, /page: window\.__WINGA_BIG_PIPE_INITIAL_PAGE__ \|\| null/);
  assert.match(dataSource, /function getBigPipeInitialProductPage\(options = \{\}\)/);
  assert.match(dataSource, /window\.__WINGA_BIG_PIPE_INITIAL_PAGE__/);
  assert.match(dataSource, /status: "big-pipe"/);
  assert.match(dataSource, /if \(!bigPipeInitialPage\?\.items\?\.length\)/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.products\?\.createProductApiTools/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.feedState\?\.createProductFeedStateTools/);
  assert.match(dataSource, /function normalizeProductPageResponse\(payload, options = \{\}, mapProduct = \(product\) => product\) \{\s+return getProductApiTools\(\)\.normalizeProductPageResponse\(payload, options, mapProduct\);/);
  assert.match(dataSource, /function filterProductsForQuery\(products = \[\], options = \{\}\) \{\s+return getProductApiTools\(\)\.filterProductsForQuery\(products, options\);/);
  assert.match(dataSource, /function applyLoadedProductPageToState\(loadedProducts, options = \{\}\) \{\s+return getProductFeedStateTools\(\)\.applyLoadedProductPageToState\(loadedProducts, options\);/);
  assert.ok(buildSource.indexOf('"src/api/runtime.js"') < buildSource.indexOf('"src/api/products.js"'));
  assert.ok(buildSource.indexOf('"src/api/products.js"') < buildSource.indexOf('"src/config/categories.js"'));
  assert.ok(buildSource.indexOf('"src/api/products.js"') < buildSource.indexOf('"src/api/feed-state.js"'));
  assert.ok(buildSource.indexOf('"src/api/feed-state.js"') < buildSource.indexOf('"src/config/categories.js"'));
  assert.match(continuationSource, /window\.WingaModules\.marketplace\.createContinuationHelpers = createContinuationHelpers;/);
  assert.match(continuationSource, /function createContinuousDiscoveryRuntime\(options = \{\}\)/);
  assert.match(continuationSource, /pendingDescriptors: normalizePendingDescriptors\(options\.pendingDescriptors\)/);
  assert.match(appSource, /window\.WingaModules\?\.marketplace\?\.createContinuationHelpers/);
  assert.match(appSource, /let homeContinuousDiscoveryRuntime = createHomeContinuousDiscoveryRuntime\(\);/);

  assert.match(dataSource, /signal: options\.signal/);
  const firstStateMutation = dataSource.indexOf("state.products = mergeUniqueProducts(state.products, receivedProducts)");
  const lookaheadRequest = dataSource.indexOf("const lookaheadPage = await state.adapter.loadProductsPage(lookaheadOptions)");
  assert.equal(lookaheadRequest, -1);
  assert.ok(firstStateMutation >= 0);
  assert.match(dataSource, /const receivedProducts = incomingProducts;/);
  assert.match(dataSource, /const appendedItems = receivedProducts\.filter/);
  assert.match(dataSource, /productFeedPageInflightRequests: new Map\(\)/);
  assert.match(dataSource, /function getProductFeedPageRequestKey\(options = \{\}\)/);
  assert.match(dataSource, /productFeedNoProgressPages: 0/);
  assert.match(dataSource, /function hasProductPageCursorAdvanced\(previousPagination = \{\}, requestedOptions = \{\}, page = \{\}\)/);
  assert.match(dataSource, /function shouldExhaustNoProgressProductPage/);
  assert.match(dataSource, /function resetProductFeedNoProgress\(\)/);
  assert.match(dataSource, /exhausted: shouldForceExhausted/);
  assert.match(dataSource, /if \(state\.productFeedPageInflightRequests\.has\(requestKey\)\)/);
  assert.match(dataSource, /state\.productFeedPageInflightRequests\.set\(requestKey, requestPromise\)/);

  assert.match(backendSource, /return String\(second\?\.id \|\| ""\)\.localeCompare\(String\(first\?\.id \|\| ""\)\);/);
});

test("marketplace continuation helpers bound media pressure without blocking hydration forever", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "continuation.js"), "utf8");
  class TestElement {
    constructor() {
      this.dataset = {};
      this.attrs = new Map();
    }
    getAttribute(name) {
      return this.attrs.get(name) || "";
    }
    setAttribute(name, value) {
      this.attrs.set(name, String(value));
    }
  }
  let now = 2000;
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Element: TestElement
  });
  vm.runInContext(source, context);
  const helpers = context.window.WingaModules.marketplace.createContinuationHelpers({
    now: () => now,
    hasHealthyMarketplaceCardMedia: () => false,
    config: {
      pendingHardTimeoutMs: 1200,
      pressureBoundedWaitMs: 900,
      hardPressurePendingMedia: 4,
      prefetchQueuePressureThreshold: 18,
      scrollPrefetchConcurrency: 4,
      feedScrollSpeedPrefetchThreshold: 0.72,
      continuousPendingMediaLookback: 8,
      continuousMaxPendingMediaCards: 2
    }
  });

  const card = new TestElement();
  card.setAttribute("data-continuation-media-pending", "true");
  card.dataset.continuationMediaPendingSince = "900";
  assert.equal(helpers.isContinuationMediaPendingStale(card, 1200), false);
  now = 2200;
  assert.equal(helpers.isContinuationMediaPendingStale(card, 1200), true);
  assert.equal(helpers.getAdaptiveContinuationLeadCardCount(0.1), 3);
  assert.equal(helpers.getAdaptiveContinuationAdmissionWindowMs(0.8), 90);
  assert.equal(helpers.getAdaptiveContinuousPendingMediaLookback("standalone-mobile", 0.1), 10);
  assert.equal(helpers.getAdaptiveContinuousPendingMediaCap("mobile", 0.1), 3);

  const snapshot = helpers.getHomeContinuationPressureSnapshot({
    pendingCount: 3,
    currentPendingCount: 1,
    prefetchQueueSize: 0,
    inflightPrefetchCount: 0,
    adaptiveCap: 2
  });
  assert.equal(snapshot.blockedByPendingWindow, true);
  assert.equal(snapshot.blockedByFeedPressure, false);

  const deferred = helpers.getHydrationAdmission({ snapshot, firstBlockedAt: 2000, now: 2500 });
  assert.equal(deferred.defer, true);
  assert.equal(deferred.reason, "pending_media");
  const released = helpers.getHydrationAdmission({ snapshot, firstBlockedAt: 2000, now: 3000 });
  assert.equal(released.defer, false);
  assert.equal(released.reason, "bounded_pressure_release");
  assert.equal(released.shouldReleasePending, true);

  const runtime = helpers.createContinuousDiscoveryRuntime({
    usedIds: new Set(["product-a"]),
    initialProductIds: ["product-a", "product-b"],
    pendingDescriptors: [
      { kind: "valid", items: [{ id: "product-c" }] },
      { kind: "empty", items: [] }
    ],
    lastVariantNormalOrdinal: -3,
    loadMoreRequestId: 7
  });
  assert.equal(runtime.normalProductOrdinal, 2);
  assert.equal(runtime.nextFeedSequenceIndex, 2);
  assert.equal(runtime.usedIds.has("product-a"), true);
  assert.equal(runtime.productLastAppearanceOrdinal["product-b"], 2);
  assert.equal(runtime.pendingDescriptors.length, 1);
  assert.equal(runtime.lastVariantNormalOrdinal, -3);
  assert.equal(runtime.loadMoreRequestId, 7);
});

test("product query surfaces share one paginated contract and bounded virtual node retention", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const profileSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const detailSource = fs.readFileSync(path.join(root, "src", "product-detail", "controller.js"), "utf8");

  assert.match(dataSource, /async queryProductsPage\(options = \{\}\)/);
  assert.match(dataSource, /query\.set\("q", String\(options\.query/);
  assert.match(dataSource, /query\.set\("category", String\(options\.category/);
  assert.match(dataSource, /query\.set\("seller", String\(options\.seller/);
  assert.match(dataSource, /while \(state\.productQueryCache\.size > 24\)/);

  assert.match(appSource, /function scheduleHomeProductQueryHydration\(delayMs = 180\)/);
  assert.match(appSource, /async function hydrateSellerProductsForProfile\(seller, options = \{\}\)/);
  assert.match(appSource, /async function hydrateProductDetailContinuationProducts\(product\)/);
  assert.match(appSource, /append: true[\s\S]*scheduleRenderCurrentView\("product_query_page_appended"\)/);
  assert.match(profileSource, /deps\.hydrateSellerProducts\(currentUser\)/);
  assert.match(profileSource, /data-profile-products-load-more/);
  assert.match(profileSource, /deps\.hydrateSellerProducts\(currentUser, \{ append: true \}\)/);
  assert.match(detailSource, /deps\.hydrateContinuationProducts\(product\)/);

  assert.match(appSource, /const HOME_INFINITE_MAX_RETAINED_VIRTUAL_NODES = 24;/);
  assert.match(appSource, /function compactHomeVirtualNodeRecords\(\)/);
  assert.match(appSource, /record\.node = null;/);
  assert.match(appSource, /createProductCardElement\(\{\s+\.\.\.product,/);
});

test("production telemetry stays silent in the browser console while transport remains active", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "monitoring", "observability.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const performanceSource = fs.readFileSync(path.join(root, "src", "monitoring", "performance.js"), "utf8");
  const marketplaceSource = fs.readFileSync(path.join(root, "src", "marketplace", "ui.js"), "utf8");
  const detailSource = fs.readFileSync(path.join(root, "src", "product-detail", "controller.js"), "utf8");
  const logged = [];
  const emitted = [];
  const listeners = {};
  const context = vm.createContext({
    console: {
      log: (...args) => logged.push(["log", ...args]),
      warn: (...args) => logged.push(["warn", ...args]),
      error: (...args) => logged.push(["error", ...args])
    },
    location: { hostname: "wingamarket.com" },
    window: {
      WingaModules: { monitoring: {} },
      addEventListener: (name, callback) => {
        listeners[name] = callback;
      }
    }
  });
  vm.runInContext(source, context);

  const observability = context.window.WingaModules.monitoring.createObservabilityModule({
    emitClientEvent: async (payload) => {
      emitted.push(payload);
    },
    consoleObject: context.console
  });
  observability.reportEvent("warn", "scrollStopToImageVisibleMs", "Experience visibility metric exceeded threshold.", {
    category: "performance",
    durationMs: 900
  });
  observability.reportEvent("info", "app_boot_completed", "Client app boot completed.", {
    category: "runtime"
  });

  assert.equal(logged.length, 0);
  assert.equal(emitted.length, 2);
  assert.deepEqual(emitted.map((event) => event.event), [
    "scrollStopToImageVisibleMs",
    "app_boot_completed"
  ]);
  assert.match(buildSource, /"src\/monitoring\/performance\.js"/);
  assert.match(performanceSource, /window\.WingaModules\.monitoring\.createPerformanceModule = createPerformanceModule;/);
  assert.match(performanceSource, /if \(isProductionRuntime\(\)\) \{\s+return queryDebugEnabled;/);
  assert.match(performanceSource, /function createMetricWindowStore\(windows = \{\}, options = \{\}\)/);
  assert.match(appSource, /window\.WingaModules\?\.monitoring\?\.createPerformanceModule/);
  assert.match(appSource, /getRuntimeMetricWindowTools\(\)\.record\(metric, value\)/);
  assert.match(appSource, /getRuntimeMetricWindowTools\(\)\.summarize\(metric\)/);
  assert.match(appSource, /if \(isExperienceMetricDebugEnabled\(\)\) \{\s+safePerformanceMark\("winga_render_start"\);/);
  assert.match(marketplaceSource, /feedVariantResurface && deps\.isPerformanceDebugEnabled\?\.\(\)/);
  assert.match(detailSource, /initialImageIndex \|\| 0\) > 0 && deps\.isPerformanceDebugEnabled\?\.\(\)/);

  const performanceContext = vm.createContext({
    window: {
      WingaModules: { monitoring: {} },
      location: { search: "", hostname: "wingamarket.com" }
    },
    performance: { now: () => 12 },
    Date,
    Math,
    Object,
    Number,
    String,
    Boolean,
    Array
  });
  vm.runInContext(performanceSource, performanceContext);
  const performanceTools = performanceContext.window.WingaModules.monitoring.createPerformanceModule({
    isProductionRuntime: () => true
  });
  const windows = { feedImageLoadLatencyMs: [] };
  const metricStore = performanceTools.createMetricWindowStore(windows, { limit: 2 });
  metricStore.record("feedImageLoadLatencyMs", 10.4);
  metricStore.record("feedImageLoadLatencyMs", 20.2);
  metricStore.record("feedImageLoadLatencyMs", 30.8);
  assert.deepEqual(windows.feedImageLoadLatencyMs, [20, 31]);
  assert.deepEqual(JSON.parse(JSON.stringify(metricStore.summarize("feedImageLoadLatencyMs"))), {
    count: 2,
    average: 26,
    max: 31,
    latest: 31
  });
  metricStore.reset();
  assert.equal(windows.feedImageLoadLatencyMs.length, 0);
});

test("service worker refreshes versioned frontend assets without trapping stale CSS", () => {
  const root = path.resolve(__dirname, "..");
  const serviceWorkerSource = fs.readFileSync(path.join(root, "sw.js"), "utf8");

  assert.match(serviceWorkerSource, /const BUILD_VERSION = "__WINGA_BUILD_VERSION__";/);
  assert.match(serviceWorkerSource, /const CACHE = `winga-shell-v7-\$\{BUILD_VERSION\}`;/);
  assert.match(serviceWorkerSource, /fetch\(event\.request, \{ cache: "no-cache" \}\)/);
  assert.match(serviceWorkerSource, /const cached = await cache\.match\(event\.request\);/);
  assert.doesNotMatch(serviceWorkerSource, /const cached = await cache\.match\(event\.request\);\s*if \(cached\) \{\s*return cached;\s*\}\s*const response = await fetch/);
});

test("production CSP is enforced from repo without inline script escape hatches", () => {
  const root = path.resolve(__dirname, "..");
  const vercelConfig = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  const backendSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "worker.js"), "utf8");
  const staticHeadersSource = fs.readFileSync(path.join(root, "_headers"), "utf8");
  const redirectsSource = fs.readFileSync(path.join(root, "_redirects"), "utf8");
  const productionVerifySource = fs.readFileSync(path.join(root, "scripts", "verify-production-shell.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const marketplaceSource = fs.readFileSync(path.join(root, "src", "marketplace", "ui.js"), "utf8");
  const globalHeaders = vercelConfig.headers.find((entry) => entry.source === "/(.*)")?.headers || [];
  const csp = globalHeaders.find((header) => header.key === "Content-Security-Policy")?.value || "";

  assert.ok(csp, "static frontend CSP must be declared in vercel.json");
  const socketHost = "wss://winga-phoenix.onrender.com";
  const policies = vercelConfig.headers.flatMap(entry => entry.headers || [])
    .filter(header => header.key === "Content-Security-Policy").map(header => header.value);
  policies.push(...staticHeadersSource.split(/\r?\n/).filter(line => line.includes("Content-Security-Policy:")));
  for (const source of [...policies, workerSource, backendSource]) {
    const connectLine = source.split(/\r?\n/).find(line => line.includes("connect-src")) || "";
    const connectValues = connectLine.slice(connectLine.indexOf("connect-src") + "connect-src".length)
      .split(";")[0].trim().split(/\s+/);
    assert.ok(connectValues.includes(socketHost));
    assert.equal(connectValues.includes("wss://*"), false);
    assert.equal(connectValues.includes("wss:"), false);
  }
  assert.match(csp, /base-uri 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /script-src 'self' https:\/\/static\.cloudflareinsights\.com/);
  assert.match(csp, /script-src-attr 'none'/);
  assert.match(csp, /style-src-attr 'unsafe-inline'/);
  assert.match(csp, /img-src[^;]*\*\.cloudflarestream\.com/);
  assert.match(csp, /media-src[^;]*\*\.cloudflarestream\.com/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.doesNotMatch(csp, /\*\.onrender\.com/);
  assert.equal(
    globalHeaders.find((header) => header.key === "Strict-Transport-Security")?.value,
    "max-age=31536000; includeSubDomains; preload"
  );
  const scriptAssetHeaders = vercelConfig.headers.find((entry) =>
    String(entry.source || "").includes("app|app-core|data-service")
  )?.headers || [];
  assert.equal(
    scriptAssetHeaders.find((header) => header.key === "Strict-Transport-Security")?.value,
    "max-age=31536000; includeSubDomains; preload"
  );
  assert.ok(scriptAssetHeaders.find((header) => header.key === "Content-Security-Policy")?.value?.includes("script-src-attr 'none'"));
  assert.match(backendSource, /const STRICT_TRANSPORT_SECURITY_HEADER = "max-age=31536000; includeSubDomains; preload"/);
  assert.match(backendSource, /headers\["Strict-Transport-Security"\] = STRICT_TRANSPORT_SECURITY_HEADER/);
  assert.match(backendSource, /"script-src 'self'"/);
  assert.match(backendSource, /"script-src-attr 'none'"/);
  assert.match(backendSource, /"Permissions-Policy": "camera=\(\), microphone=\(\), geolocation=\(\), payment=\(\)"/);
  assert.match(workerSource, /const STRICT_TRANSPORT_SECURITY_HEADER = "max-age=31536000; includeSubDomains; preload"/);
  assert.match(workerSource, /"Strict-Transport-Security": STRICT_TRANSPORT_SECURITY_HEADER/);
  assert.match(workerSource, /headers\.set\("Strict-Transport-Security", STRICT_TRANSPORT_SECURITY_HEADER\)/);
  assert.match(staticHeadersSource, /Strict-Transport-Security: max-age=31536000; includeSubDomains; preload/);
  assert.match(staticHeadersSource, /\/app\.js[\s\S]*Cache-Control: public, max-age=300, must-revalidate/);
  assert.match(staticHeadersSource, /\/app\.js[\s\S]*Strict-Transport-Security: max-age=31536000; includeSubDomains; preload/);
  assert.match(staticHeadersSource, /script-src 'self' https:\/\/static\.cloudflareinsights\.com/);
  assert.match(staticHeadersSource, /script-src-attr 'none'/);
  assert.doesNotMatch(staticHeadersSource, /unsafe-eval/);
  assert.doesNotMatch(staticHeadersSource, /script-src[^;\n]*unsafe-inline/);
  assert.match(productionVerifySource, /extractVersionedAssetPath\(homeHtml, \/src="\(\\\/app\\\.js\\\?v=/);
  assert.match(productionVerifySource, /assertHardenedHeaders\(route\.path, response\.headers/);
  assert.match(productionVerifySource, /assertProductsApi\(route\.path, bodyText, response\.headers\)/);
  assert.match(productionVerifySource, /assertCsrfApi\(route\.path, bodyText, response\.headers\)/);
  assert.match(productionVerifySource, /\/api\/products\?limit=1&page=1/);
  assert.match(productionVerifySource, /\/api\/auth\/csrf-token/);
  assert.doesNotMatch(productionVerifySource, /\{ path: "\/app\.js", kind: "javascript" \}/);
  assert.match(workerSource, /"Content-Security-Policy": buildContentSecurityPolicy/);
  assert.match(workerSource, /function hardenResponseHeaders\(response, env/);
  assert.match(workerSource, /hardenResponseHeaders\(await env\.ASSETS\.fetch\(request\), env\)/);
  assert.match(workerSource, /hardenResponseHeaders\(await proxyToOrigin\(request, env\), env\)/);
  assert.match(workerSource, /let cachedAssetBuildVersion = "00000000000000";/);
  assert.match(workerSource, /async function resolveAssetBuildVersion\(env\)/);
  assert.match(workerSource, /const buildVersion = await resolveAssetBuildVersion\(env\);/);
  assert.match(workerSource, /env\.ASSETS\.fetch\(new Request\("https:\/\/wingamarket\.com\/build-version\.json"\)\)/);
  assert.match(workerSource, /const OPTIONAL_BOOTSTRAP_CONTEXT_TIMEOUT_MS = 220;/);
  assert.match(workerSource, /const streamTask = \(async \(\) => \{/);
  assert.match(workerSource, /ctx\.waitUntil\(streamTask\.catch\(\(\) => \{\}\)\);/);
  assert.match(workerSource, /withTimeoutValue\(\s*fetchUsers\(origin, headers, OPTIONAL_BOOTSTRAP_CONTEXT_TIMEOUT_MS\)/);
  assert.match(workerSource, /withTimeoutValue\(\s*fetchSession\(origin, headers, OPTIONAL_BOOTSTRAP_CONTEXT_TIMEOUT_MS\)/);
  assert.match(workerSource, /status: users\.length \|\| session \? "loaded" : "loaded-products-first"/);

  assert.match(workerSource, /<meta name="winga-build" content="\$\{escapeHtml\(buildVersion\)\}">/);
  assert.match(workerSource, /data-winga-build-version/);
  assert.match(workerSource, /\/style\.css\$\{assetVersionQuery\}/);
  assert.match(workerSource, /\/winga-modules\.js\$\{assetVersionQuery\}[\s\S]*\/data-service\.js\$\{assetVersionQuery\}/);
  assert.match(workerSource, /script-src-attr 'none'/);
  assert.match(workerSource, /nonce="\$\{escapeHtml\(scriptNonce\)\}"/);
  assert.match(workerSource, /"X-Winga-Worker-Mode": "streaming-shell"/);
  assert.match(workerSource, /id="forgot-password-link"/);
  assert.match(workerSource, /"X-Winga-Bootstrap-Status": "background-stream"/);
  assert.match(workerSource, /"X-Winga-Bootstrap-Context-Budget": String\(OPTIONAL_BOOTSTRAP_CONTEXT_TIMEOUT_MS\)/);
  assert.match(workerSource, /"Server-Timing": buildWorkerServerTiming/);
  assert.match(workerSource, /const LCP_PRELOAD_CACHE_READ_BUDGET_MS = 25;/);
  assert.match(workerSource, /readCachedLcpImageUrl\(\{ timeoutMs: LCP_PRELOAD_CACHE_READ_BUDGET_MS \}\)/);
  assert.match(buildSource, /function syncWorkerBuildVersionConfig\(\)/);
  assert.match(buildSource, /WINGA_BUILD_VERSION = "\$\{assetVersion\}"/);
  assert.equal(redirectsSource.includes("https://winga-pflp.onrender.com/api"), false);
  assert.match(redirectsSource, /worker\.js before static asset routing/);
  assert.doesNotMatch(appSource, /onclick="return window\.__wingaOpenPromotionFromTrigger/);
  assert.doesNotMatch(marketplaceSource, /onclick:\s*"return window\.__wingaOpenPromotionFromTrigger/);
});

test("production domain routing verifier catches API shell fallthrough", () => {
  const root = path.resolve(__dirname, "..");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const domainVerifySource = fs.readFileSync(path.join(root, "scripts", "verify-domain-routing.js"), "utf8");
  const workerPerformanceVerifySource = fs.readFileSync(path.join(root, "scripts", "verify-worker-performance.js"), "utf8");

  assert.equal(packageJson.scripts["verify:domain-routing"], "node scripts/verify-domain-routing.js");
  assert.equal(packageJson.scripts["verify:frontend-worker-routing"], "node scripts/verify-domain-routing.js --runtime=worker");
  assert.equal(packageJson.scripts["verify:worker-performance"], "node scripts/verify-worker-performance.js");
  assert.match(domainVerifySource, /FRONTEND_ORIGIN/);
  assert.match(domainVerifySource, /VERCEL_ORIGIN/);
  assert.match(domainVerifySource, /BACKEND_ORIGIN/);
  assert.match(domainVerifySource, /FRONTEND_RUNTIME/);
  assert.match(domainVerifySource, /--runtime=/);
  assert.match(domainVerifySource, /frontend API products/);
  assert.match(domainVerifySource, /frontend CSRF/);
  assert.match(domainVerifySource, /application\\\/json/);
  assert.match(domainVerifySource, /X-Vercel-Id/);
  assert.match(domainVerifySource, /Cloudflare Worker traffic/);
  assert.match(domainVerifySource, /Expected CF-Ray and no X-Vercel-Id/);
  assert.match(workerPerformanceVerifySource, /rel=preload;\\s\*as=image;\\s\*fetchpriority=high/);
  assert.match(workerPerformanceVerifySource, /preloadTagCount/);
  assert.match(workerPerformanceVerifySource, /data-winga-build-version/);
  assert.match(workerPerformanceVerifySource, /x-winga-worker-mode/);
  assert.match(workerPerformanceVerifySource, /background-stream/);
  assert.match(workerPerformanceVerifySource, /x-winga-bootstrap-context-budget/);
  assert.match(workerPerformanceVerifySource, /bounded optional bootstrap context budget/);
  assert.match(workerPerformanceVerifySource, /worker-shell;dur=/);
});

test("production builds expose one verifiable app version", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const verifySource = fs.readFileSync(path.join(root, "scripts", "verify-production-shell.js"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "worker.js"), "utf8");
  const workerConfigSource = fs.readFileSync(path.join(root, "wrangler.toml"), "utf8");

  assert.match(appSource, /window\.WINGA_BUILD_VERSION = APP_BOOT_BUILD_VERSION/);
  assert.match(appSource, /data-winga-build-version/);
  assert.match(buildSource, /writeBuildVersionManifest/);
  assert.match(buildSource, /build-version\.json/);
  assert.match(buildSource, /source: "build-vercel-static"/);
  assert.match(verifySource, /\/build-version\.json/);
  assert.match(verifySource, /extractBuildVersionFromHtml/);
  assert.match(verifySource, /extractServiceWorkerVersion/);
  assert.match(verifySource, /Production build versions do not match/);
  assert.match(workerSource, /url\.pathname === "\/build-version\.json"/);
  assert.match(workerConfigSource, /run_worker_first = \[[^\]]*"\/index\.html"[^\]]*"\/build-version\.json"/);
  assert.match(workerSource, /normalizedPath === "\/index\.html"/);
  assert.match(workerSource, /source: "worker-deployment-binding"/);
  assert.match(workerSource, /const configuredVersion = getConfiguredBuildVersion\(env\);\s+if \(configuredVersion\)/);
});

test("backend intelligence platform normalizes and classifies canonical marketplace events", async () => {
  const root = path.resolve(__dirname, "..");
  const { createIntelligencePlatform } = require(path.join(root, "backend", "intelligence-platform.js"));
  const appended = [];
  const persisted = [];
  const platform = createIntelligencePlatform({
    appendEvent: async (entry) => appended.push(entry),
    persistEvent: async (event, scores) => persisted.push({ event, scores }),
    now: () => new Date("2026-06-30T09:00:00.000Z"),
    logger: { warn() {} }
  });

  const event = await platform.ingestClientEvent({
    level: "info",
    event: "product_created",
    message: "Seller created product",
    category: "orders",
    fingerprint: "buyer-flow",
    context: {
      productId: "product-1",
      surface: "home-feed",
      appVersion: "20260630090000"
    }
  }, {
    session: { username: "buyer_one" },
    req: { headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)", "cf-ipcountry": "TZ" } },
    store: { products: [{ id: "product-1", uploadedBy: "seller_one" }] }
  });

  assert.equal(event.eventType, "product_uploaded");
  assert.equal(event.schemaVersion, "2026-09-15.canonical-event.v1");
  assert.equal(event.domain, "supply");
  assert.equal(event.entityType, "product");
  assert.equal(event.actorType, "person");
  assert.equal(event.outcome, "supply_added");
  assert.equal(event.productId, "product-1");
  assert.equal(event.sellerId, "seller_one");
  assert.equal(event.buyerId, "buyer_one");
  assert.equal(event.feedContext, "home-feed");
  assert.equal(event.location, "TZ");
  assert.equal(event.deviceType, "mobile");
  assert.equal(event.quality.known, true);
  assert.equal(event.quality.scoreableProduct, true);
  assert.equal(event.quality.scoreableSeller, true);
  assert.equal(platform.getSummary().queue.enqueued, 1);
  await platform.drainForTests();
  assert.equal(appended[0].event, "intelligence_event");
  assert.equal(appended[0].eventType, "product_uploaded");
  assert.equal(appended[0].schemaVersion, "2026-09-15.canonical-event.v1");
  assert.equal(appended[0].domain, "supply");
  assert.equal(persisted[0].event.eventType, "product_uploaded");
  assert.equal(persisted[0].scores.productScore.id, "product-1");
  assert.equal(persisted[0].scores.sellerScore.id, "seller_one");
  assert.equal(platform.getSummary().topProducts[0].id, "product-1");
  assert.equal(platform.getSummary().topSellers[0].id, "seller_one");
});

test("canonical intelligence event catalog keeps business domains machine-readable", () => {
  const root = path.resolve(__dirname, "..");
  const { EVENT_CONTRACTS, getEventContract } = require(path.join(root, "backend", "intelligence-platform.js"));
  assert.equal(EVENT_CONTRACTS.product_purchased.outcome, "purchase");
  assert.equal(EVENT_CONTRACTS.demand_requested.domain, "demand");
  assert.equal(getEventContract("video_complete").domain, "video");
  assert.equal(getEventContract("unknown_future_event").domain, "observability");
});

test("authoritative business mutations dispatch intelligence outside their critical path", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  assert.match(serverSource, /function dispatchBusinessIntelligenceEvent/);
  assert.match(serverSource, /setImmediate\(\(\) => \{/);
  ["product_uploaded", "product_edited", "product_deleted", "conversation_signal", "order_created", "promotion_started", "promotion_ended", "notification_clicked"].forEach((eventName) => {
    assert.match(serverSource, new RegExp(`event: [\\\"']${eventName}[\\\"']`));
  });
  assert.match(serverSource, /following \? "person_followed" : "person_unfollowed"/);
  assert.match(serverSource, /nextStatus === "delivered" \? "product_purchased" : "order_status_changed"/);
  assert.match(serverSource, /Business intelligence event failed open/);
});

test("intelligence decision layer is durable, worker-driven, observable, and fail-soft", () => {
  const root = path.resolve(__dirname, "..");
  const migration = require(path.join(root, "backend", "migrations", "intelligence-decision-layer.js"));
  const dbSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "backend", "intelligence-queue-worker.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const analyticsSource = fs.readFileSync(path.join(root, "src", "admin", "ui.js"), "utf8");
  assert.equal(migration.id, "2026091511_intelligence_decision_layer");
  ["intelligence_relationships", "intelligence_forecasts", "intelligence_recommendations", "intelligence_job_runs"].forEach((table) => {
    assert.equal(migration.statements.some((statement) => statement.includes(table)), true);
  });
  assert.match(dbSource, /async function refreshIntelligenceDecisionOutputs/);
  assert.match(dbSource, /deterministic-commerce-v1/);
  assert.match(dbSource, /active_commerce_goal/);
  assert.match(dbSource, /JOIN intelligence_relationships supply_edge/);
  assert.match(dbSource, /knowledge_graph_supplier/);
  assert.match(dbSource, /privacy', 'aggregate-only'/);
  assert.match(workerSource, /refreshIntelligenceDecisionOutputs/);
  assert.match(serverSource, /readIntelligenceDecisionHealth/);
  assert.match(serverSource, /readIntelligenceRecommendations\("person", user\.username/);
  assert.match(analyticsSource, /data\.intelligenceRecommendations\?\.seller/);
  assert.match(analyticsSource, /data\.intelligenceRecommendations\?\.personal/);
  assert.match(analyticsSource, /goalRecommendation\?\.entityKey \|\| goal\.productId/);
});

test("canonical product and seller scores are modular, capped, and feed compatible", () => {
  const root = path.resolve(__dirname, "..");
  const migration = require(path.join(root, "backend", "migrations", "intelligence-composite-scores.js"));
  const dbSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");
  assert.equal(migration.id, "2026091512_intelligence_composite_scores");
  assert.equal(migration.statements.some((statement) => statement.includes("CHECK (score BETWEEN 0 AND 100)")), true);
  ["freshness", "demand", "engagement", "commerce", "seller_quality", "supply_fit", "trust", "communication", "fulfillment", "reputation"].forEach((component) => {
    assert.match(dbSource, new RegExp(component));
  });
  assert.match(dbSource, /COALESCE\(cpis\.score, pis\.score, 0\)/);
  assert.match(dbSource, /COALESCE\(csis\.score, sis\.score, 0\)/);
  assert.match(dbSource, /cpis\.expires_at > NOW\(\)/);
});

test("backend intelligence scoring caps repeated contributions and preserves noisy history", async () => {
  const root = path.resolve(__dirname, "..");
  const { createIntelligencePlatform } = require(path.join(root, "backend", "intelligence-platform.js"));
  const persisted = [];
  const platform = createIntelligencePlatform({
    appendEvent: async () => {},
    persistEvent: async (event, scores) => persisted.push({ event, scores }),
    now: () => new Date("2026-06-30T09:00:00.000Z"),
    logger: { warn() {} }
  });
  const context = {
    session: { username: "buyer_one" },
    req: { headers: { "user-agent": "Mozilla/5.0", "cf-ipcountry": "TZ" } },
    store: { products: [{ id: "product-1", uploadedBy: "seller_one" }] }
  };

  for (let index = 0; index < 5; index += 1) {
    await platform.ingestClientEvent({
      level: "info",
      event: "product_viewed",
      fingerprint: "buyer-flow",
      context: { productId: "product-1", surface: "home-feed" }
    }, context);
  }
  const noisy = await platform.ingestClientEvent({
    level: "info",
    event: "random_debug_noise",
    fingerprint: "buyer-flow",
    context: { route: "/" }
  }, context);
  await platform.drainForTests();

  assert.equal(noisy.quality.known, false);
  assert.equal(noisy.quality.scoreableProduct, false);
  assert.equal(platform.getProductScore("product-1").score, 3);
  assert.equal(platform.getProductScore("product-1").signals.product_viewed, 3);
  assert.equal(platform.getSellerScore("seller_one").signals.product_viewed, 3);
  assert.equal(platform.getSummary().queue.scoreSuppressed, 4);
  assert.equal(persisted.length, 6);
  assert.equal(persisted[persisted.length - 1].scores.productScore, null);
});

test("backend intelligence platform bounds persistence queue under pressure", async () => {
  const root = path.resolve(__dirname, "..");
  const { createIntelligencePlatform } = require(path.join(root, "backend", "intelligence-platform.js"));
  const blocker = new Promise(() => {});
  const platform = createIntelligencePlatform({
    appendEvent: async () => blocker,
    persistEvent: async () => {},
    maxQueueSize: 2,
    persistenceConcurrency: 1,
    now: () => new Date("2026-06-30T09:00:00.000Z"),
    logger: { warn() {} }
  });

  for (let index = 1; index <= 12; index += 1) {
    await platform.ingestClientEvent({ level: "info", event: "product_viewed", context: { productId: `product-${index}` } });
  }

  const summary = platform.getSummary();
  assert.equal(summary.queue.accepted, 12);
  assert.equal(summary.queue.enqueued, 12);
  assert.equal(summary.queue.active, 1);
  assert.equal(summary.queue.depth, 10);
  assert.equal(summary.queue.dropped, 1);
  assert.equal(summary.queue.maxSize, 10);
  assert.equal(summary.queue.concurrency, 1);
});

test("backend intelligence uses durable queue hooks when PostgreSQL is available", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const adminControllerSource = fs.readFileSync(path.join(root, "src", "admin", "controller.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const monitorSource = fs.readFileSync(path.join(root, "scripts", "check-intelligence-health.js"), "utf8");
  const workflowSource = fs.readFileSync(path.join(root, ".github", "workflows", "intelligence-health.yml"), "utf8");
  const dbSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "backend", "intelligence-queue-worker.js"), "utf8");
  const edgeWorkerSource = fs.readFileSync(path.join(root, "worker.js"), "utf8");
  const queueWorkerSource = fs.readFileSync(path.join(root, "cloudflare", "intelligence-worker.js"), "utf8");
  const rootWranglerSource = fs.readFileSync(path.join(root, "wrangler.toml"), "utf8");
  const wranglerSource = fs.readFileSync(path.join(root, "wrangler.intelligence.toml"), "utf8");
  const runbookSource = fs.readFileSync(path.join(root, "backend", "INTELLIGENCE_QUEUE.md"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const opsScriptSource = fs.readFileSync(path.join(root, "scripts", "intelligence-ops.js"), "utf8");

  assert.match(dbSource, /CREATE TABLE IF NOT EXISTS intelligence_event_queue/);
  assert.match(dbSource, /FOR UPDATE SKIP LOCKED/);
  assert.match(dbSource, /idx_intelligence_event_queue_pending_created/);
  assert.match(dbSource, /idx_intelligence_event_queue_failed_updated/);
  assert.match(dbSource, /idx_intelligence_event_queue_processing_locked/);
  assert.match(dbSource, /idx_intelligence_event_queue_completed_processed/);
  assert.match(dbSource, /idx_intelligence_event_queue_dead_updated/);
  assert.match(dbSource, /idx_intelligence_event_queue_updated_at/);
  assert.match(dbSource, /idx_intelligence_event_queue_attempts/);
  assert.doesNotMatch(dbSource, /GROUP BY status/);
  assert.match(dbSource, /function enqueueIntelligenceEvent/);
  assert.match(dbSource, /function claimIntelligenceQueueBatch/);
  assert.match(dbSource, /function readIntelligenceQueueHealth/);
  assert.match(dbSource, /function readIntelligenceQueueJobs/);
  assert.match(dbSource, /function retryIntelligenceQueueItems/);
  assert.match(dbSource, /function markIntelligenceQueueItemsDead/);
  assert.match(dbSource, /function recoverStaleIntelligenceQueueJobs/);
  assert.match(dbSource, /function pruneCompletedIntelligenceQueueJobs/);
  assert.match(dbSource, /function pruneIntelligenceRawEvents/);
  assert.match(dbSource, /idx_intelligence_events_happened_at/);
  assert.match(dbSource, /idx_demand_events_created_at/);
  assert.match(dbSource, /idx_search_demand_events_happened_at/);
  assert.match(dbSource, /CREATE TABLE IF NOT EXISTS intelligence_daily_snapshots/);
  assert.match(dbSource, /idx_intelligence_daily_snapshots_date_updated/);
  assert.match(dbSource, /idx_intelligence_daily_snapshots_updated/);
  assert.match(dbSource, /function refreshIntelligenceDailySnapshots/);
  assert.match(dbSource, /function readIntelligenceSnapshotSummary/);
  assert.match(dbSource, /function readIntelligenceSnapshotHealth/);
  assert.match(dbSource, /estimated_total_snapshots/);
  assert.doesNotMatch(dbSource, /COUNT\(\*\)::int AS total_snapshots/);
  assert.match(serverSource, /postgresStore\?\.enqueueIntelligenceEvent/);
  assert.match(serverSource, /function processIntelligenceQueueOnce/);
  assert.match(serverSource, /recoverStaleIntelligenceQueueJobs/);
  assert.match(serverSource, /pruneCompletedIntelligenceQueueJobs/);
  assert.match(serverSource, /INTELLIGENCE_QUEUE_PROCESSOR_MODE/);
  assert.match(serverSource, /INTELLIGENCE_HEALTH_SCHEMA_VERSION/);
  assert.match(serverSource, /privacy: "ops-aggregate-only"/);
  assert.match(serverSource, /criticalPath: false/);
  assert.match(serverSource, /normalizeIntelligenceQueueProcessorMode/);
  assert.match(serverSource, /shouldRunStandbyIntelligenceQueue/);
  assert.match(serverSource, /INTELLIGENCE_QUEUE_STANDBY_AFTER_SECONDS/);
  assert.match(serverSource, /INTELLIGENCE_RAW_EVENT_RETENTION_DAYS/);
  assert.match(serverSource, /DEMAND_RAW_EVENT_RETENTION_DAYS/);
  assert.match(serverSource, /SEARCH_DEMAND_RAW_EVENT_RETENTION_DAYS/);
  assert.match(serverSource, /INTELLIGENCE_SNAPSHOT_WINDOW_DAYS/);
  assert.match(serverSource, /INTELLIGENCE_SNAPSHOT_STALE_SECONDS/);
  assert.match(serverSource, /refreshIntelligenceDailySnapshots/);
  assert.match(serverSource, /readIntelligenceSnapshotHealth/);
  assert.match(serverSource, /snapshot_missing/);
  assert.match(serverSource, /snapshot_stale/);
  assert.match(serverSource, /decision_refresh_failed/);
  assert.match(serverSource, /decision_refresh_stale/);
  assert.match(serverSource, /stale_recommendations/);
  assert.match(serverSource, /INTELLIGENCE_DECISION_STALE_SECONDS/);
  assert.match(serverSource, /standbyFallbackRuns/);
  assert.match(serverSource, /rawPruned/);
  assert.match(serverSource, /trendSnapshots: Array\.isArray\(persistent\.trendSnapshots\)/);
  assert.match(serverSource, /function buildIntelligenceOpsSnapshot/);
  assert.match(serverSource, /intelligenceSummary\.opsSnapshot = buildIntelligenceOpsSnapshot\(intelligenceSummary\)/);
  assert.match(serverSource, /topEventTypes: Array\.isArray\(persistent\.topEventTypes\)/);
  assert.match(serverSource, /topProducts: Array\.isArray\(persistent\.topProducts\)/);
  assert.match(serverSource, /INTELLIGENCE_QUEUE_EMBEDDED_WORKER/);
  assert.match(serverSource, /getIntelligenceQueueAlerts/);
  assert.match(serverSource, /\/api\/intelligence\/queue-events/);
  assert.match(serverSource, /QUEUE_WEBHOOK_SECRET/);
  assert.match(serverSource, /OPS_HEALTH_TOKEN/);
  assert.match(serverSource, /\/api\/ops\/intelligence\/queue-health/);
  assert.match(serverSource, /\/api\/ops\/intelligence\/queue-items/);
  assert.match(serverSource, /\/api\/ops\/intelligence\/queue-retry/);
  assert.match(serverSource, /\/api\/ops\/intelligence\/queue-dead/);
  assert.match(serverSource, /normalizeIntelligenceQueueStatuses/);
  assert.match(serverSource, /ops_token_queue_retry/);
  assert.match(serverSource, /ops_token_queue_mark_dead/);
  assert.match(serverSource, /\/api\/admin\/ops\/intelligence-queue/);
  assert.match(serverSource, /\/api\/admin\/ops\/intelligence-queue\/retry/);
  assert.match(serverSource, /\/api\/admin\/ops\/intelligence-queue\/dead/);
  assert.match(serverSource, /X-Ops-Health-Token/i);
  assert.match(serverSource, /normalizeQueueRecoveryIds/);
  assert.match(serverSource, /CLIENT_EVENT_DEDUPE_TTL_MS/);
  assert.match(serverSource, /evaluateClientEventIngestion/);
  assert.match(serverSource, /AUTOMATION_USER_AGENT_PATTERN/);
  assert.match(serverSource, /client_event_dropped/);
  assert.match(serverSource, /INTELLIGENCE_QUEUE_PENDING_AGE_ALERT_SECONDS/);
  assert.match(serverSource, /oldestPendingAgeSeconds/);
  assert.match(serverSource, /processing_stall/);
  assert.match(serverSource, /buildIntelligenceQueueHealthReport/);
  assert.match(serverSource, /startIntelligenceQueueWorker\(\)/);
  assert.match(serverSource, /intelligenceSummary\.durableQueue/);
  assert.equal(packageJson.scripts["worker:intelligence"], "node backend/intelligence-queue-worker.js");
  assert.equal(packageJson.scripts["worker:intelligence:once"], "node backend/intelligence-queue-worker.js --once");
  assert.equal(packageJson.scripts["monitor:intelligence"], "node scripts/check-intelligence-health.js");
  assert.equal(typeof packageJson.scripts["deploy:worker:frontend"], 'string');
  assert.equal(packageJson.scripts["deploy:worker:intelligence"], "npx wrangler deploy --config wrangler.intelligence.toml");
  assert.equal(packageJson.scripts["ops:intelligence:list"], "node scripts/intelligence-ops.js list");
  assert.equal(packageJson.scripts["ops:intelligence:retry"], "node scripts/intelligence-ops.js retry");
  assert.equal(packageJson.scripts["ops:intelligence:dead"], "node scripts/intelligence-ops.js dead");
  assert.match(workerSource, /claimIntelligenceQueueBatch/);
  assert.match(workerSource, /completeIntelligenceQueueItem/);
  assert.match(workerSource, /failIntelligenceQueueItem/);
  assert.match(workerSource, /pruneIntelligenceRawEvents/);
  assert.match(workerSource, /INTELLIGENCE_RAW_EVENT_RETENTION_DAYS/);
  assert.match(workerSource, /refreshIntelligenceDailySnapshots/);
  assert.match(workerSource, /INTELLIGENCE_SNAPSHOT_WINDOW_DAYS/);
  assert.match(workerSource, /SIGTERM/);
  assert.match(edgeWorkerSource, /async queue\(batch, env, ctx\)/);
  assert.match(edgeWorkerSource, /forwardIntelligenceQueueBatch/);
  assert.match(edgeWorkerSource, /X-Winga-Queue-Secret/);
  assert.match(queueWorkerSource, /async queue\(batch, env, ctx\)/);
  assert.match(queueWorkerSource, /forwardIntelligenceQueueBatch/);
  assert.match(queueWorkerSource, /X-Winga-Queue-Secret/);
  assert.doesNotMatch(queueWorkerSource, /ASSETS/);
  assert.match(rootWranglerSource, /name = "mkubwa"/);
  assert.match(rootWranglerSource, /main = "\.\/worker\.js"/);
  assert.match(rootWranglerSource, /workers_dev = false/);
  assert.match(rootWranglerSource, /\[assets\]/);
  assert.match(rootWranglerSource, /directory = "\.\/public"/);
  assert.match(rootWranglerSource, /binding = "ASSETS"/);
  assert.match(rootWranglerSource, /\[\[routes\]\]/);
  assert.match(rootWranglerSource, /pattern = "wingamarket\.com\/\*"/);
  assert.match(rootWranglerSource, /pattern = "www\.wingamarket\.com\/\*"/);
  assert.match(rootWranglerSource, /ORIGIN_BASE_URL = "https:\/\/winga-pflp\.onrender\.com"/);
  assert.doesNotMatch(rootWranglerSource, /cloudflare\/intelligence-worker\.js/);
  assert.match(wranglerSource, /name = "winga-intelligence-worker"/);
  assert.match(wranglerSource, /main = "\.\/cloudflare\/intelligence-worker\.js"/);
  assert.match(wranglerSource, /workers_dev = false/);
  assert.match(wranglerSource, /\[observability\]/);
  assert.match(wranglerSource, /enabled = true/);
  assert.match(wranglerSource, /head_sampling_rate = 1/);
  assert.match(wranglerSource, /\[\[queues\.producers\]\]/);
  assert.match(wranglerSource, /binding = "WINGA_INTELLIGENCE_QUEUE"/);
  assert.match(wranglerSource, /\[\[queues\.consumers\]\]/);
  assert.match(wranglerSource, /dead_letter_queue = "winga-intelligence-events-dlq"/);
  assert.doesNotMatch(wranglerSource, /\[assets\]/);
  assert.doesNotMatch(wranglerSource, /\[\[routes\]\]/);
  assert.match(runbookSource, /Managed External Queue Upgrade Path/);
  assert.match(runbookSource, /Cloudflare Queues/);
  assert.match(runbookSource, /AWS SQS/);
  assert.match(runbookSource, /INTELLIGENCE_QUEUE_PROCESSOR_MODE=primary\|standby\|off/);
  assert.match(runbookSource, /INTELLIGENCE_RAW_EVENT_RETENTION_DAYS=180/);
  assert.match(runbookSource, /INTELLIGENCE_SNAPSHOT_WINDOW_DAYS=14/);
  assert.match(runbookSource, /INTELLIGENCE_SNAPSHOT_STALE_SECONDS=93600/);
  assert.match(runbookSource, /Daily Snapshot Aggregation/);
  assert.match(runbookSource, /catalog estimates instead of\s+full-table snapshot counts/);
  assert.match(runbookSource, /Raw Event Retention/);
  assert.match(runbookSource, /standby fallback/);
  assert.match(runbookSource, /npm run monitor:intelligence/);
  assert.match(runbookSource, /Exit codes:/);
  assert.match(runbookSource, /GitHub Scheduled Health Check/);
  assert.match(runbookSource, /Token-based Ops Recovery/);
  assert.match(runbookSource, /schema\/version\/privacy markers/);
  assert.match(runbookSource, /OPS_HEALTH_TOKEN=<same value used by the backend health endpoint>/);
  assert.match(runbookSource, /INTELLIGENCE_ALERT_WEBHOOK_URL=<Slack\/Discord\/BetterStack\/Make\/Zapier webhook>/);
  assert.match(runbookSource, /Incident Severity And Response/);
  assert.match(runbookSource, /First-response checklist/);
  assert.match(adminControllerSource, /function buildOpsSignalLines/);
  assert.match(adminControllerSource, /admin\.promotionApprovedTitle/);
  assert.match(adminControllerSource, /admin\.partialDataBody/);
  assert.match(appSource, /promotion\.choosePlanTitle/);
  assert.match(appSource, /promotion\.submittedBody/);
  assert.match(adminControllerSource, /Intelligence queue:/);
  assert.match(adminControllerSource, /Queue counts:/);
  assert.match(adminControllerSource, /Daily snapshots:/);
  assert.match(adminControllerSource, /Snapshot health:/);
  assert.match(adminControllerSource, /Ops contract:/);
  assert.match(adminControllerSource, /Trend snapshot:/);
  assert.match(adminControllerSource, /Top event:/);
  assert.doesNotMatch(adminControllerSource, /event_payload|score_payload|metadata\.buyerId/);
  assert.match(monitorSource, /OPS_HEALTH_TOKEN/);
  assert.match(monitorSource, /INTELLIGENCE_HEALTH_TOKEN/);
  assert.match(monitorSource, /EXIT_WARNING = 1/);
  assert.match(monitorSource, /EXIT_CRITICAL = 2/);
  assert.match(monitorSource, /EXIT_CONFIG = 3/);
  assert.match(monitorSource, /EXIT_NETWORK = 4/);
  assert.match(monitorSource, /X-Ops-Health-Token/);
  assert.match(monitorSource, /readiness/);
  assert.match(monitorSource, /schemaVersion/);
  assert.match(monitorSource, /criticalPath/);
  assert.match(monitorSource, /INTELLIGENCE_ALERT_WEBHOOK_URL/);
  assert.match(monitorSource, /rawPruned/);
  assert.match(monitorSource, /snapshots/);
  assert.match(monitorSource, /snapshotHealth/);
  assert.match(monitorSource, /function sanitizeMonitorPayload/);
  assert.match(monitorSource, /async function sendAlertWebhook/);
  assert.match(monitorSource, /source: "winga-intelligence-health"/);
  assert.doesNotMatch(monitorSource, /console\.log\(token|process\.stdout\.write\(token/);
  assert.match(opsScriptSource, /\/api\/ops\/intelligence\/queue-items/);
  assert.match(opsScriptSource, /\/api\/ops\/intelligence\/queue-retry/);
  assert.match(opsScriptSource, /\/api\/ops\/intelligence\/queue-dead/);
  assert.match(opsScriptSource, /OPS_HEALTH_TOKEN/);
  assert.match(opsScriptSource, /INTELLIGENCE_OPS_BASE_URL/);
  assert.match(opsScriptSource, /X-Ops-Health-Token/);
  assert.match(opsScriptSource, /sanitizeOutput/);
  assert.doesNotMatch(opsScriptSource, /console\.log\(token|process\.stdout\.write\(token/);
  assert.match(workflowSource, /name: Winga Intelligence Health/);
  assert.match(workflowSource, /cron: "\*\/15 \* \* \* \*"/);
  assert.match(workflowSource, /OPS_HEALTH_TOKEN: \$\{\{ secrets\.OPS_HEALTH_TOKEN \}\}/);
  assert.match(workflowSource, /INTELLIGENCE_ALERT_WEBHOOK_URL: \$\{\{ secrets\.INTELLIGENCE_ALERT_WEBHOOK_URL \}\}/);
  assert.match(workflowSource, /node-version: "24"/);
  assert.match(workflowSource, /npm run monitor:intelligence/);
  assert.doesNotMatch(workflowSource, /wingaopshealth|DATABASE_URL|QUEUE_WEBHOOK_SECRET/);
});

test("backend demand service normalizes and aggregates sold out demand signals", () => {
  const root = path.resolve(__dirname, "..");
  const { createDemandService, summarizeDemandEvents } = require(path.join(root, "backend", "demand-service.js"));
  const service = createDemandService({
    now: () => new Date("2026-06-30T09:00:00.000Z")
  });
  const product = {
    id: "product-demand-1",
    name: "White Dress",
    uploadedBy: "seller_one",
    category: "wanawake-magauni",
    availability: "sold_out"
  };
  const event = service.recordDemand({
    action: "want_back",
    color: "White",
    size: "m",
    country: "tz",
    region: "Dar es Salaam"
  }, product, {
    username: "buyer_one",
    headers: {},
    clientIp: "127.0.0.1"
  });

  assert.equal(event.productId, "product-demand-1");
  assert.equal(event.sellerId, "seller_one");
  assert.equal(event.action, "want_back");
  assert.equal(event.color, "white");
  assert.equal(event.size, "M");
  assert.equal(event.country, "TZ");
  assert.ok(event.dedupeKey);

  const summary = summarizeDemandEvents([event], [product])[0];
  assert.equal(summary.productId, "product-demand-1");
  assert.equal(summary.waitingUsers, 1);
  assert.equal(summary.restockInterest, 1);
  assert.equal(summary.topColors[0].color, "white");
  assert.equal(summary.topSizes[0].size, "M");
});

test("production frontend routes same-domain API requests to the backend origin", () => {
  const root = path.resolve(__dirname, "..");
  const vercelConfig = JSON.parse(fs.readFileSync(path.join(root, "vercel.json"), "utf8"));
  const staticRedirectsSource = fs.readFileSync(path.join(root, "_redirects"), "utf8");
  const apiProxySource = fs.readFileSync(path.join(root, "api", "[...path].js"), "utf8");
  const wranglerSource = fs.readFileSync(path.join(root, "wrangler.toml"), "utf8");
  const workerSource = fs.readFileSync(path.join(root, "worker.js"), "utf8");
  const rewrites = Array.isArray(vercelConfig.rewrites) ? vercelConfig.rewrites : [];
  const redirects = Array.isArray(vercelConfig.redirects) ? vercelConfig.redirects : [];
  const apiRewrite = rewrites.find((entry) => entry.source === "/api/:path*");

  assert.ok(apiRewrite, "Vercel must not let /api requests fall through to the static app shell.");
  assert.equal(apiRewrite.destination, "https://winga-pflp.onrender.com/api/:path*");
  assert.ok(
    redirects.some((entry) => entry.source === "/api/product/:id" && entry.destination === "/product/:id"),
    "Product share redirects must remain explicit while general API requests proxy to the backend."
  );
  assert.match(staticRedirectsSource, /^\/api\/product\/\* \/product\/:splat 302$/m);
  assert.match(staticRedirectsSource, /General \/api\/\* traffic is handled by/);
  assert.doesNotMatch(staticRedirectsSource, /https:\/\/winga-pflp\.onrender\.com\/api\/:splat 200/);
  assert.match(apiProxySource, /const BACKEND_API_ORIGIN = "https:\/\/winga-pflp\.onrender\.com"/);
  assert.match(apiProxySource, /bodyParser: false/);
  assert.match(apiProxySource, /MAX_PROXY_BODY_BYTES = 20 \* 1024 \* 1024/);
  assert.match(apiProxySource, /HOP_BY_HOP_HEADERS/);
  assert.match(apiProxySource, /headers\["x-winga-proxy"\] = "vercel-api"/);
  const workerFirstRoutes = JSON.parse(wranglerSource.match(/run_worker_first = (\[[^\]]*\])/)[1]);
  for (const route of ['/', '/index.html', '/build-version.json', '/feed', '/product/*', '/profile/*', '/collection/*', '/reel/*', '/short/*', '/invite/*', '/api/*', '/uploads/*', '/__winga-image__']) assert.ok(workerFirstRoutes.includes(route), route);
  assert.match(workerSource, /function isAppShellRoute\(pathname = "\/"\)/);
});

test("worker cycles production image arrays without dropping gallery images", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "worker.js"), "utf8")
    .replace("export default {", "const __workerDefault = {");
  const context = vm.createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    Headers,
    Request,
    Response,
    fetch: async () => {
      throw new Error("Network access is not expected in worker unit tests.");
    }
  });
  vm.runInContext(source, context);

  const product = {
    id: "five-images",
    name: "Five images",
    images: ["one.jpg", "two.jpg", "three.jpg", "four.jpg", "five.jpg"]
  };
  const normalized = Array.from({ length: 6 }, (_, feedPosition) =>
    context.normalizeProductForStream(product, { feedPosition })
  );

  assert.deepEqual(
    normalized.map((item) => item.feedInitialImageIndex),
    [0, 1, 2, 3, 4, 0]
  );
  normalized.forEach((item) => {
    assert.deepEqual(Array.from(item.images), product.images.map((image) => `/${image}`));
  });

  const secondCardHtml = context.buildDiscoveryProductCardHtml(normalized[1], 1, {
    usersById: {},
    session: null
  });
  assert.match(secondCardHtml, /data-open-image-index="1"/);
  assert.match(secondCardHtml, /data-feed-sequence-index="2"/);
  assert.match(secondCardHtml, /data-feed-gallery-initial-index="1"/);
  assert.match(secondCardHtml, /data-feed-gallery-current="2"/);
  assert.match(secondCardHtml, /data-feed-gallery-stable-ratio="4 \/ 5"/);
  assert.match(secondCardHtml, /data-fit-mode="contain"/);

  const soldOutHtml = context.buildDiscoveryProductCardHtml({
    ...normalized[0],
    availability: "sold_out"
  }, 0, {
    usersById: {},
    session: null
  });
  assert.match(soldOutHtml, /sold-out-ribbon/);
  assert.match(soldOutHtml, /SOLD OUT/);
});

test("worker emits one matching LCP image preload in the response header and HTML head", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "worker.js"), "utf8")
    .replace("export default {", "const __workerDefault = {");
  const context = vm.createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    Headers,
    Request,
    Response,
    fetch: async () => {
      throw new Error("Network access is not expected in worker unit tests.");
    }
  });
  vm.runInContext(source, context);
  assert.equal(context.isAppShellRoute("/"), true);
  assert.equal(context.isAppShellRoute("/feed"), true);
  assert.equal(context.isAppShellRoute("/product/product-123"), true);
  assert.equal(context.isAppShellRoute("/product/product-123/"), true);
  assert.equal(context.isAppShellRoute("/api/products"), false);

  assert.match(source, /const LCP_PRELOAD_TIMEOUT_MS = 3000;/);
  assert.match(source, /const LCP_PRELOAD_CACHE_TTL_SECONDS = 60 \* 5;/);
  assert.match(source, /const preloadProductsPromise = fetchPreloadProductPage\(origin, request\);/);
  assert.match(source, /function fetchPreloadProductPage\(origin, request\)/);
  assert.match(source, /limit: Math\.min\(DEFAULT_FEED_LIMIT, 6\),/);
  assert.match(source, /timeoutMs: LCP_PRELOAD_TIMEOUT_MS/);
  assert.match(source, /function readCachedLcpImageUrl\(options = \{\}\)/);
  assert.match(source, /function refreshCachedLcpImageUrl\(preloadProductsPromise\)/);
  assert.match(source, /function getFirstPreloadableFeedImageUrl\(products = \[\]\)/);
  assert.match(source, /function withJsonAcceptHeaders\(headers = new Headers\(\)\)/);
  assert.match(source, /nextHeaders\.set\("Accept", "application\/json"\)/);
  assert.doesNotMatch(source, /preloadBootstrap = await Promise\.race/);
  assert.match(source, /const LCP_PRELOAD_CACHE_READ_BUDGET_MS = 25;/);
  assert.match(source, /let lcpPreloadStatus = cachedLcpImageUrl \? "memory-hit" : "cache-miss-background-refresh";/);
  assert.match(source, /await readCachedLcpImageUrl\(\{ timeoutMs: LCP_PRELOAD_CACHE_READ_BUDGET_MS \}\)/);
  assert.match(source, /\.feed-skeleton-card\{overflow:hidden;contain:layout paint;content-visibility:auto;contain-intrinsic-size:0 620px\}/);
  assert.match(source, /\.feed-skeleton-media\{width:100%;height:auto;aspect-ratio:4\/5;min-height:0;border-radius:0;/);
  assert.match(source, /#products-container\[data-layout-mode\]>\.feed-skeleton-card\{[\s\S]*padding:0;[\s\S]*border-radius:0;/);
  assert.ok(
    source.indexOf('let lcpImageUrl = cachedLcpImageUrl || "";') < source.indexOf("const preloadLinkHeader = buildImagePreloadLinkHeaderFromUrl(lcpImageUrl);"),
    "LCP preload should prefer the in-memory image candidate before building response headers"
  );
  assert.ok(
    source.indexOf("const preloadLinkHeader = buildImagePreloadLinkHeaderFromUrl(lcpImageUrl);") < source.indexOf("ctx.waitUntil(refreshCachedLcpImageUrl(preloadProductsPromise));"),
    "LCP cache refresh must not block document response headers"
  );

  const product = context.normalizeProductForStream({
    id: "lcp-product",
    images: ["first.jpg", "second.jpg"]
  }, { feedPosition: 1 });
  const lcpImageUrl = context.getPrimaryFeedImageUrl(product);
  const firstPreloadable = context.getFirstPreloadableFeedImageUrl([{ images: ["data:image/png;base64,abc"] }, product]);
  const header = context.buildImagePreloadLinkHeader([product]);
  const html = context.buildDocumentShellStart({
    lcpImageUrl,
    origin: "https://winga-pflp.onrender.com"
  });

  assert.equal(lcpImageUrl, "/second.jpg");
  assert.equal(firstPreloadable, "/second.jpg");
  assert.equal(header, "</second.jpg>; rel=preload; as=image; fetchpriority=high");
  assert.match(html, /<link rel="preload" as="image" href="\/second\.jpg" fetchpriority="high">/);
  assert.match(html, /<link rel="preconnect" href="https:\/\/winga-pflp\.onrender\.com" crossorigin>/);
  assert.equal((html.match(/rel="preload" as="image"/g) || []).length, 1);
  assert.match(html, /id="product-image-file"[^>]*accept="image\/\*,video\/\*/);
  assert.doesNotMatch(html, /id="product-video-file"/);
  assert.match(html, /id="product-video-status"/);
  assert.match(html, /id="product-video-progress"/);
  assert.match(html, /id="product-video-retry"/);
  assert.match(html, /id="product-video-remove"/);

  const productOg = context.buildProductOpenGraphOverrides({
    items: [{ id: "shared-product", name: "Gauni & Viatu", images: ["/uploads/shared.jpg"] }]
  }, "shared-product", "https://wingamarket.com/product/shared-product");
  const productHtml = context.buildDocumentShellStart({ ogOverrides: productOg });
  assert.match(productHtml, /<meta property="og:title" content="Gauni &amp; Viatu">/);
  assert.match(productHtml, /<meta property="og:image" content="https:\/\/wingamarket\.com\/uploads\/shared\.jpg">/);
  assert.match(productHtml, /<meta property="og:url" content="https:\/\/wingamarket\.com\/product\/shared-product">/);
  assert.match(productHtml, /<meta name="twitter:title" content="Gauni &amp; Viatu">/);

  const missingProductHtml = context.buildDocumentShellStart({
    ogOverrides: context.buildProductOpenGraphOverrides({ items: [] }, "missing", "https://wingamarket.com/product/missing")
  });
  assert.match(missingProductHtml, /<meta property="og:title" content="NUNUA KWA WAUZAJI WALIOTHIBITISHWA">/);
  assert.match(missingProductHtml, /<meta property="og:url" content="https:\/\/wingamarket\.com\/">/);

  const firstCardHtml = context.buildDiscoveryProductCardHtml(product, 0, {
    usersById: {},
    session: null
  });
  const secondCardHtml = context.buildDiscoveryProductCardHtml(product, 1, {
    usersById: {},
    session: null
  });
  assert.equal((firstCardHtml.match(/fetchpriority="high"/g) || []).length, 1);
  assert.equal((secondCardHtml.match(/fetchpriority="high"/g) || []).length, 0);
  assert.match(firstCardHtml, /loading="eager"\s+fetchpriority="high"/);
  assert.match(secondCardHtml, /loading="eager"\s+fetchpriority="auto"/);
});

test("worker preserves stored image ratios while using fixed CLS-safe feed media", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "worker.js"), "utf8")
    .replace("export default {", "const __workerDefault = {");
  const context = vm.createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    Headers,
    Request,
    Response,
    fetch: async () => {
      throw new Error("Network access is not expected in worker unit tests.");
    }
  });
  vm.runInContext(source, context);

  const normalized = context.normalizeProductForStream({
    id: "ratio-aware",
    name: "Ratio aware",
    images: ["portrait.jpg", "landscape.jpg"],
    imageAspectRatios: [0.665, 1.5]
  }, { feedPosition: 1 });
  const html = context.buildDiscoveryProductCardHtml(normalized, 1, {
    usersById: {},
    session: null
  });

  assert.equal(normalized.feedInitialImageIndex, 1);
  assert.deepEqual(Array.from(normalized.imageAspectRatios), [0.665, 1.5]);
  assert.match(html, /data-feed-gallery-stable-ratio="1\.5"/);
  assert.match(html, /data-fit-mode="contain"/);
  assert.match(html, /aspect-ratio:1\.5/);
});

test("worker selects structured variants and falls back when a variant has no images", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "worker.js"), "utf8")
    .replace("export default {", "const __workerDefault = {");
  const variantWarnings = [];
  const context = vm.createContext({
    URL,
    URLSearchParams,
    TextEncoder,
    console: {
      ...console,
      warn: (...args) => variantWarnings.push(args)
    },
    setTimeout,
    clearTimeout,
    Headers,
    Request,
    Response,
    fetch: async () => {
      throw new Error("Network access is not expected in worker unit tests.");
    }
  });
  vm.runInContext(source, context);

  const selected = context.normalizeProductForStream({
    id: "structured",
    images: ["main-a.jpg", "main-b.jpg"],
    variants: [
      { color: "white", images: ["white-a.jpg", "white-b.jpg"] },
      { color: "black", images: ["black-a.jpg", "black-b.jpg"] }
    ]
  }, { feedPosition: 1 });
  assert.equal(selected.selectedVariantIndex, 1);
  assert.equal(selected.variantColor, "black");
  assert.equal(selected.feedInitialImageIndex, 0);
  assert.deepEqual(Array.from(selected.images), ["/black-a.jpg", "/black-b.jpg"]);
  assert.match(
    context.buildDiscoveryProductCardHtml(selected, 1, { usersById: {}, session: null }),
    /<span class="variant-badge">black<\/span>/
  );

  const fallback = context.normalizeProductForStream({
    id: "empty-variant",
    images: ["main-a.jpg", "main-b.jpg", "main-c.jpg"],
    variants: [
      { color: "white", images: ["white.jpg"] },
      { color: "black", images: [] }
    ]
  }, { feedPosition: 1 });
  assert.equal(fallback.selectedVariantIndex, 1);
  assert.equal(fallback.variantColor, "black");
  assert.equal(fallback.variantImageFallback, true);
  assert.equal(fallback.feedInitialImageIndex, 1);
  assert.deepEqual(Array.from(fallback.images), ["/main-a.jpg", "/main-b.jpg", "/main-c.jpg"]);

  const fallbackAfterRenormalize = context.normalizeProductForStream(fallback, { feedPosition: 1 });
  assert.equal(fallbackAfterRenormalize.variantImageFallback, true);
  assert.equal(fallbackAfterRenormalize.feedInitialImageIndex, 1);
  assert.deepEqual(Array.from(fallbackAfterRenormalize.images), ["/main-a.jpg", "/main-b.jpg", "/main-c.jpg"]);
  assert.equal(variantWarnings.length, 0);
});

test("client variant entries prefer selected resurfacing indexes and preserve sequence continuity", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "marketplace", "ui.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const variantSource = fs.readFileSync(path.join(root, "src", "marketplace", "variants.js"), "utf8");
  const continuationSource = fs.readFileSync(path.join(root, "src", "marketplace", "continuation.js"), "utf8");

  assert.match(buildSource, /"src\/marketplace\/variants\.js"/);
  assert.match(variantSource, /window\.WingaModules\.marketplace\.createVariantHelpers = createVariantHelpers;/);
  assert.match(variantSource, /item\?\.visibleImageIndex\s*\?\?\s*item\?\.feedInitialImageIndex\s*\?\?\s*item\?\.variantDisplayIndex/);
  assert.match(appSource, /window\.WingaModules\?\.marketplace\?\.createVariantHelpers/);
  assert.match(appSource, /homeContinuousDiscoveryRuntime = createHomeContinuousDiscoveryRuntime\(\{\s+usedIds: new Set\(Array\.from\(options\.usedProductIds/);
  assert.match(continuationSource, /nextFeedSequenceIndex: initialProductIds\.length/);
  assert.match(appSource, /HOME_VARIANT_RESURFACE_MIN_BATCH_INDEX = 1/);
  assert.match(appSource, /HOME_VARIANT_RESURFACE_MIN_RECENT_IDS = 6/);
  assert.match(appSource, /variantDisplayIndex:\s*initialImageIndex,\s*feedInitialImageIndex:\s*initialImageIndex/);
  assert.match(uiSource, /feedEntryType === "variant"\s*\?\s*\(product\?\.visibleImageIndex \?\? product\?\.feedInitialImageIndex \?\? product\?\.variantDisplayIndex/);
  assert.match(uiSource, /const stableInitialImageIndex = Math\.max\(0, variantDisplayIndex\);/);
  assert.match(uiSource, /className: "variant-badge"/);
  assert.match(uiSource, /media\.style\.aspectRatio = stableMediaRatio/);
});

test("marketplace variant helpers preserve feed identity and image selection", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "variants.js"), "utf8");
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } }
  });
  vm.runInContext(source, context);
  const helpers = context.window.WingaModules.marketplace.createVariantHelpers({
    getUniqueRenderableImageIndexes: (product) => Array.isArray(product?.images)
      ? product.images.map((_, index) => index)
      : [],
    getRenderableMarketplaceImages: (product) => Array.isArray(product?.images) ? product.images : []
  });

  const product = { id: "shirt-1", images: ["white.jpg", "black.jpg", "red.jpg"] };
  assert.equal(helpers.getSmartVariantIndex(4, 3), 1);
  assert.equal(helpers.getFeedEntryDisplayImageIndex({ ...product, feedEntryType: "variant" }, 2), 2);
  assert.equal(helpers.getFeedEntryDisplayImageIndex({ ...product, feedInitialImageIndex: 5 }, 0), 2);
  assert.equal(helpers.getProductVariantCount({ ...product, variants: [{}, {}] }), 2);
  assert.equal(helpers.buildContinuousDiscoveryCandidateKey({ ...product, feedEntryType: "variant", visibleImageIndex: 1 }), "variant:shirt-1:1");
  assert.equal(
    helpers.dedupeContinuousDiscoveryFeedItems([
      { ...product },
      { ...product },
      { ...product, feedEntryType: "variant", visibleImageIndex: 1 }
    ]).map((item) => helpers.buildContinuousDiscoveryCandidateKey(item)).join("|"),
    "product:shirt-1|variant:shirt-1:1"
  );
  assert.equal(helpers.reorderProductImagesForVariant(product, 2).join("|"), "red.jpg|white.jpg|black.jpg");
  assert.equal(helpers.getVariantInitialImageIndex(product, 2), 2);
  assert.equal(helpers.resolvePreferredVariantImageIndex([3, 1, 2], 2), 2);
  assert.equal(helpers.shouldUseVariantScrollSlot(30), true);
  assert.equal(helpers.getDeterministicVariantSlotIndex([1, 2, 3], { batchIndex: 1 }), 3);
});

test("filterProducts keeps only approved items and matches keyword/category", () => {
  const products = [
    { id: "1", name: "Kiatu Cheupe", shop: "Asha Shop", category: "viatu", status: "approved", availability: "available", _searchText: createProductSearchText({ name: "Kiatu Cheupe", shop: "Asha Shop" }) },
    { id: "2", name: "Gauni Red", shop: "Neema", category: "gauni", status: "pending", availability: "available", _searchText: createProductSearchText({ name: "Gauni Red", shop: "Neema" }) },
    { id: "3", name: "Sketi Blue", shop: "Asha Shop", category: "sketi", status: "approved", availability: "available", _searchText: createProductSearchText({ name: "Sketi Blue", shop: "Asha Shop" }) }
  ];

  const result = filterProducts({
    products,
    keyword: "asha",
    selectedCategory: "viatu"
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].id, "1");
});

test("filterProducts matches broad suruali intent across related subtypes", () => {
  const products = [
    {
      id: "cloth-trouser",
      name: "Office trouser",
      shop: "Moshi Menswear",
      category: "wanaume-suruali-kitambaa",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Office trouser", shop: "Moshi Menswear", category: "wanaume-suruali-kitambaa" })
    },
    {
      id: "jeans",
      name: "Blue denim",
      shop: "Moshi Menswear",
      category: "wanaume-jeans",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Blue denim", shop: "Moshi Menswear", category: "wanaume-jeans" })
    },
    {
      id: "shirt",
      name: "Formal shirt",
      shop: "Moshi Menswear",
      category: "wanaume-mashati",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Formal shirt", shop: "Moshi Menswear", category: "wanaume-mashati" })
    }
  ];

  const result = filterProducts({
    products,
    keyword: "suruali",
    selectedCategory: "all"
  });

  assert.deepEqual(result.map((item) => item.id), ["cloth-trouser", "jeans"]);
});

test("filterProducts matches mixed-intent multi-word queries without depending on exact phrase order", () => {
  const products = [
    {
      id: "jean-black",
      name: "Black denim jean",
      shop: "City Denim",
      category: "wanaume-jeans",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Black denim jean", shop: "City Denim", category: "wanaume-jeans" })
    },
    {
      id: "shirt-black",
      name: "Black formal shirt",
      shop: "City Denim",
      category: "wanaume-mashati",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Black formal shirt", shop: "City Denim", category: "wanaume-mashati" })
    }
  ];

  const result = filterProducts({
    products,
    keyword: "suruali black",
    selectedCategory: "all"
  });

  assert.deepEqual(result.map((item) => item.id), ["jean-black"]);
});

test("getSearchQueryDescriptor expands broad shoe intent without dropping exact keywords", () => {
  const descriptor = getSearchQueryDescriptor("shoe");
  assert.ok(descriptor.expandedTerms.includes("shoe"));
  assert.ok(descriptor.expandedTerms.includes("viatu"));
  assert.ok(descriptor.expandedTerms.includes("sneaker"));
});

test("search dropdown merges immediate results with broad global matches", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.match(appSource, /\[\.\.\.immediateItems,\s*\.\.\.globalMatches\]\.forEach/);
  assert.match(appSource, /seenIds\.has\(productId\)/);
});

test("filterProducts respects expanded top categories like electronics", () => {
  const products = [
    {
      id: "phone",
      name: "Tecno Spark",
      shop: "Amani Tech",
      category: "electronics-simu",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Tecno Spark", shop: "Amani Tech", category: "electronics-simu" })
    },
    {
      id: "pot",
      name: "Sufuria",
      shop: "Mama Pishi",
      category: "vyombo-sufuria",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Sufuria", shop: "Mama Pishi", category: "vyombo-sufuria" })
    }
  ];

  const result = filterProducts({
    products,
    keyword: "",
    selectedCategory: "electronics"
  });

  assert.equal(result.length, 1);
  assert.equal(result[0].id, "phone");
});

test("filterProducts respects new lifestyle categories like sherehe and casual", () => {
  const products = [
    {
      id: "party",
      name: "Dress ya party",
      shop: "Amani Boutique",
      category: "sherehe-mavazi",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Dress ya party", shop: "Amani Boutique", category: "sherehe-mavazi" })
    },
    {
      id: "casual",
      name: "Weekend set",
      shop: "Amani Boutique",
      category: "casual-kila-siku",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({ name: "Weekend set", shop: "Amani Boutique", category: "casual-kila-siku" })
    }
  ];

  const shereheResult = filterProducts({
    products,
    keyword: "party",
    selectedCategory: "sherehe"
  });
  const casualResult = filterProducts({
    products,
    keyword: "casual",
    selectedCategory: "casual"
  });

  assert.equal(shereheResult.length, 1);
  assert.equal(shereheResult[0].id, "party");
  assert.equal(casualResult.length, 1);
  assert.equal(casualResult[0].id, "casual");
});

test("filterProducts matches shop and seller search terms", () => {
  const products = [
    {
      id: "shop-1",
      name: "Gauni la harusi",
      shop: "Asha Boutique",
      uploadedBy: "asha_seller",
      category: "wanawake-gauni",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({
        name: "Gauni la harusi",
        shop: "Asha Boutique",
        uploadedBy: "asha_seller",
        category: "wanawake-gauni"
      })
    },
    {
      id: "shop-2",
      name: "Kiatu cha ngozi",
      shop: "Musa Footwear",
      uploadedBy: "musa_store",
      category: "viatu",
      status: "approved",
      availability: "available",
      _searchText: createProductSearchText({
        name: "Kiatu cha ngozi",
        shop: "Musa Footwear",
        uploadedBy: "musa_store",
        category: "viatu"
      })
    }
  ];

  const shopResult = filterProducts({
    products,
    keyword: "Asha Boutique",
    selectedCategory: "all"
  });
  const sellerResult = filterProducts({
    products,
    keyword: "musa_store",
    selectedCategory: "all"
  });

  assert.equal(shopResult.length, 1);
  assert.equal(shopResult[0].id, "shop-1");
  assert.equal(sellerResult.length, 1);
  assert.equal(sellerResult[0].id, "shop-2");
});

test("filterProducts ranks image matches by similarity", () => {
  const products = [
    { id: "1", name: "One", shop: "Shop", category: "viatu", status: "approved", availability: "available", imageSignature: "1111", _searchText: "one shop" },
    { id: "2", name: "Two", shop: "Shop", category: "viatu", status: "approved", availability: "available", imageSignature: "1010", _searchText: "two shop" }
  ];

  const result = filterProducts({
    products,
    imageSignature: "1111",
    similarityThreshold: 0.5,
    similarityFn: (left, right) => left === right ? 1 : 0.75
  });

  assert.equal(result[0].id, "1");
  assert.ok(result[0].imageMatchScore >= result[1].imageMatchScore);
});

test("getShowcaseProducts prefers available approved high-signal items", () => {
  const result = getShowcaseProducts([
    { id: "low", status: "approved", availability: "available", image: "a", likes: 1, views: 1 },
    { id: "high", status: "approved", availability: "available", image: "b", likes: 5, views: 3 },
    { id: "sold", status: "approved", availability: "sold_out", image: "c", likes: 100, views: 100 },
    { id: "pending", status: "pending", availability: "available", image: "d", likes: 100, views: 100 }
  ]);

  assert.equal(result[0].id, "high");
  assert.equal(result.length, 2);
});

test("getShowcaseProducts admits sold out demand cards only when demand is real", () => {
  const result = getShowcaseProducts([
    { id: "available", status: "approved", availability: "available", image: "a", likes: 2, views: 4 },
    {
      id: "wanted",
      status: "approved",
      availability: "sold_out",
      image: "b",
      likes: 1,
      views: 2,
      demandSummary: {
        demandScore: 28,
        waitingUsers: 6,
        restockInterest: 5
      }
    },
    { id: "empty-sold", status: "approved", availability: "sold_out", image: "c", likes: 80, views: 80 }
  ]);

  assert.equal(result.some((product) => product.id === "wanted"), true);
  assert.equal(result.some((product) => product.id === "empty-sold"), false);
});

test("canRenderBuyButton enforces approved non-self non-sold-out products", () => {
  assert.equal(canRenderBuyButton({ uploadedBy: "seller-b", status: "approved", availability: "available" }, "seller-a"), true);
  assert.equal(canRenderBuyButton({ uploadedBy: "seller-a", status: "approved", availability: "available" }, "seller-a"), false);
  assert.equal(canRenderBuyButton({ uploadedBy: "seller-b", status: "pending", availability: "available" }, "seller-a"), false);
  assert.equal(canRenderBuyButton({ uploadedBy: "seller-b", status: "approved", availability: "sold_out" }, "seller-a"), false);
  assert.equal(canRenderBuyButton({ uploadedBy: "seller-b", status: "approved", availability: "reserved" }, "seller-a"), false);
});

test("getOrderActionState enforces seller confirm, buyer receipt, and 48h cancel", () => {
  const now = Date.now();
  const oldPlaced = {
    status: "placed",
    paymentStatus: "pending",
    paymentIntentStatus: "submitted",
    buyerUsername: "buyer-a",
    sellerUsername: "seller-b",
    createdAt: new Date(now - (49 * 60 * 60 * 1000)).toISOString()
  };
  const paid = {
    status: "paid",
    paymentStatus: "paid",
    buyerUsername: "buyer-a",
    sellerUsername: "seller-b",
    createdAt: new Date(now).toISOString()
  };
  const confirmed = {
    status: "confirmed",
    paymentStatus: "paid",
    buyerUsername: "buyer-a",
    sellerUsername: "seller-b",
    createdAt: new Date(now).toISOString()
  };
  const processing = { ...confirmed, status: "processing" };
  const shipped = { ...confirmed, status: "shipped", deliveryConfirmBy: new Date(now + 60_000).toISOString() };

  assert.deepEqual(getOrderActionState(paid, "seller-b", now), {
    canVerifyPayment: false,
    canRejectPayment: false,
    canConfirm: true,
    canStartProcessing: false,
    canMarkShipped: false,
    canConfirmReceived: false,
    canDispute: false,
    canCancel: false
  });

  assert.deepEqual(getOrderActionState(oldPlaced, "buyer-a", now), {
    canVerifyPayment: false,
    canRejectPayment: false,
    canConfirm: false,
    canStartProcessing: false,
    canMarkShipped: false,
    canConfirmReceived: false,
    canDispute: false,
    canCancel: true
  });

  assert.deepEqual(getOrderActionState(oldPlaced, "seller-b", now), {
    canVerifyPayment: true,
    canRejectPayment: true,
    canConfirm: false,
    canStartProcessing: false,
    canMarkShipped: false,
    canConfirmReceived: false,
    canDispute: false,
    canCancel: false
  });

  assert.equal(getOrderActionState(confirmed, "seller-b", now).canStartProcessing, true);
  assert.equal(getOrderActionState(processing, "seller-b", now).canMarkShipped, true);
  assert.deepEqual(getOrderActionState(shipped, "buyer-a", now), {
    canVerifyPayment: false,
    canRejectPayment: false,
    canConfirm: false,
    canStartProcessing: false,
    canMarkShipped: false,
    canConfirmReceived: true,
    canDispute: true,
    canCancel: false
  });
});

test("getOrderLifecycleMeta maps order states to a clear buyer-seller journey", () => {
  assert.equal(getOrderLifecycleMeta({ status: "placed", paymentStatus: "pending" }).id, "pending_verification");
  assert.equal(getOrderLifecycleMeta({ status: "paid", paymentStatus: "paid" }).id, "seller_reviewing");
  assert.equal(getOrderLifecycleMeta({ status: "confirmed", paymentStatus: "paid" }).id, "agreed");
  assert.equal(getOrderLifecycleMeta({ status: "processing", paymentStatus: "paid" }).id, "processing");
  assert.equal(getOrderLifecycleMeta({ status: "shipped", paymentStatus: "paid" }).id, "shipped");
  assert.equal(getOrderLifecycleMeta({ status: "delivered", paymentStatus: "paid" }).id, "completed");
  assert.equal(getOrderLifecycleMeta({ status: "disputed", paymentStatus: "paid" }).id, "disputed");
  assert.equal(getOrderLifecycleMeta({ status: "cancelled", paymentStatus: "pending" }).id, "cancelled");
});

test("resolveBootView returns home for valid session and login otherwise", () => {
  assert.equal(resolveBootView(true), "home");
  assert.equal(resolveBootView(false), "login");
});

test("authenticated product refresh preserves paginated feed contract", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const refreshStart = dataSource.indexOf("async refreshProducts(options = {}) {");
  const refreshEnd = dataSource.indexOf("async requestWhatsappChange", refreshStart);
  const refreshProductsSource = refreshStart >= 0 && refreshEnd > refreshStart
    ? dataSource.slice(refreshStart, refreshEnd)
    : "";

  assert.ok(refreshProductsSource, "refreshProducts implementation should be present");
  assert.match(refreshProductsSource, /typeof state\.adapter\.loadProductsPage === "function"/);
  assert.match(refreshProductsSource, /await state\.adapter\.loadProductsPage\(\{/);
  assert.match(refreshProductsSource, /applyLoadedProductPageToState\(refreshedPage,\s*\{/);
  assert.match(refreshProductsSource, /preserveFeedPagination/);
  assert.match(refreshProductsSource, /replace:\s*!preserveFeedPagination/);
  assert.match(refreshProductsSource, /latestPagination/);
  assert.match(refreshProductsSource, /continuationPagination/);
  assert.match(refreshProductsSource, /nextCursor:\s*String\(continuationPagination\.nextCursor/);
  assert.match(refreshProductsSource, /loadedCount:\s*state\.products\.length/);
  assert.match(refreshProductsSource, /markHydrated:\s*true/);
  assert.doesNotMatch(refreshProductsSource, /setFullProductFeedPagination\(state\.products\);[\s\S]*?loadProductsPage/);
  assert.match(appSource, /refreshProducts\.call\(window\.WingaDataLayer,\s*\{\s*preserveFeedPagination:\s*true/);
  const homeActionStart = appSource.indexOf("const HOME_TAB_TOP_THRESHOLD");
  const homeActionEnd = appSource.indexOf("function handleMobileShellAction", homeActionStart);
  const homeActionSource = appSource.slice(homeActionStart, homeActionEnd);
  assert.equal((appSource.match(/function openShellHome\(/g) || []).length, 1);
  assert.match(homeActionSource, /HOME_TAB_TOP_THRESHOLD = 72/);
  assert.match(homeActionSource, /Array\.from\(navItems \|\| \[\]\)/);
  assert.match(homeActionSource, /home_tab_navigate/);
  assert.match(homeActionSource, /home_tab_scroll_to_top/);
  assert.match(homeActionSource, /home_tab_refresh/);
  assert.doesNotMatch(homeActionSource, /window\.location\.reload/);
  assert.doesNotMatch(homeActionSource, /resetHomeBrowseState\(\)/);
});

test("authenticated passive view tracking never reloads or replaces the paginated feed", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const trackingStart = dataSource.lastIndexOf("async trackProductView(productId) {");
  const trackingEnd = dataSource.indexOf("async restoreSession", trackingStart);
  const trackingSource = trackingStart >= 0 && trackingEnd > trackingStart
    ? dataSource.slice(trackingStart, trackingEnd)
    : "";

  assert.ok(trackingSource, "trackProductView state implementation should be present");
  assert.match(trackingSource, /state\.adapter\.trackProductView\(productId\)/);
  assert.match(trackingSource, /mergeProductMutationResult\(productId, result\)/);
  assert.doesNotMatch(trackingSource, /state\.adapter\.loadProducts/);
  assert.doesNotMatch(trackingSource, /applyLoadedProductPageToState/);
  assert.doesNotMatch(trackingSource, /productFeedPagination\s*=/);
  const marketplaceUiSource = fs.readFileSync(path.join(root, "src", "marketplace", "ui.js"), "utf8");
  assert.match(marketplaceUiSource, /PASSIVE_VIEW_VISIBILITY_THRESHOLD = 0\.55/);
  assert.match(marketplaceUiSource, /PASSIVE_VIEW_DWELL_MS = 650/);
  assert.match(marketplaceUiSource, /new window\.IntersectionObserver/);
  assert.match(marketplaceUiSource, /entry\.intersectionRatio < PASSIVE_VIEW_VISIBILITY_THRESHOLD/);
  assert.doesNotMatch(marketplaceUiSource, /index < passiveViewLimit && deps\.trackView\(product\)/);
});

test("product mutations patch canonical items without resetting Home pagination", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const mutationStart = dataSource.indexOf("function syncProductFeedCounts");
  const mutationEnd = dataSource.indexOf("function normalizePaginationCursor", mutationStart);
  const mutationHelpers = mutationStart >= 0 && mutationEnd > mutationStart
    ? dataSource.slice(mutationStart, mutationEnd)
    : "";
  const trackingStart = dataSource.lastIndexOf("async trackProductView(productId) {");
  const apiStart = dataSource.lastIndexOf("async createProduct(product) {", trackingStart);
  const apiEnd = dataSource.indexOf("async restoreSession", trackingStart);
  const apiSource = apiStart >= 0 && apiEnd > apiStart ? dataSource.slice(apiStart, apiEnd) : "";

  assert.match(mutationHelpers, /function mergeProductMutationResult/);
  assert.match(mutationHelpers, /function removeProductMutationResult/);
  assert.match(mutationHelpers, /loadedCount:\s*state\.products\.length/);
  assert.match(apiSource, /mergeProductMutationResult\(result\?\.id, result, \{ insert: true \}\)/);
  assert.match(apiSource, /mergeProductMutationResult\(productId, result\)/);
  assert.match(apiSource, /removeProductMutationResult\(productId\)/);
  assert.match(apiSource, /\["banned", "deactivated"\]\.includes/);
  assert.doesNotMatch(apiSource, /state\.products = (?:sortProductsNewestFirst\()?await state\.adapter\.loadProducts/);
  assert.doesNotMatch(apiSource, /state\.users = await state\.adapter\.loadUsers/);
  assert.doesNotMatch(apiSource, /setFullProductFeedPagination\(state\.products\)/);
});

test("legacy product gallery escapes user-controlled HTML attributes", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const galleryStart = appSource.indexOf("function renderProductGallery(product)");
  const galleryEnd = appSource.indexOf("function beginPurchaseFlow", galleryStart);
  const gallerySource = galleryStart >= 0 && galleryEnd > galleryStart
    ? appSource.slice(galleryStart, galleryEnd)
    : "";

  assert.ok(gallerySource, "renderProductGallery implementation should be present");
  assert.match(gallerySource, /const safeProductId = escapeHtml\(product\?\.id \|\| ""\)/);
  assert.match(gallerySource, /const safeProductName = escapeHtml\(product\?\.name \|\| "Product"\)/);
  assert.match(gallerySource, /src="\$\{escapeHtml\(firstImage\)\}"/);
  assert.doesNotMatch(gallerySource, /alt="\$\{product\.name\}"/);
  assert.doesNotMatch(gallerySource, /data-gallery-stage="\$\{product\.id\}"/);
  assert.doesNotMatch(gallerySource, /data-image="\$\{sanitizeImageSource\(image,/);
});

test("app template actions escape data attributes and selector lookups", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");

  assert.match(appSource, /function escapeCssAttributeValue\(value\)/);
  assert.match(appSource, /const safeProductSelectorId = escapeCssAttributeValue\(productId\)/);
  assert.match(appSource, /const safeTargetSelectorId = escapeCssAttributeValue\(targetId\)/);
  assert.match(appSource, /data-report-product="\$\{safeProductId\}"/);
  assert.match(appSource, /data-report-seller="\$\{safeSellerId\}"/);
  assert.match(appSource, /data-open-saved-product="\$\{escapeHtml\(product\.id \|\| ""\)\}"/);
  assert.match(appSource, /data-open-person-profile="\$\{safeSellerUsername\}"/);
  assert.match(appSource, /data-share-seller-shop="\$\{safeSellerUsername\}"/);
  assert.match(appSource, /data-promote-product="\$\{escapeHtml\(product\.id \|\| ""\)\}"/);
  assert.match(appSource, /data-open-product="\$\{safeProductId\}"/);
  assert.match(appSource, /data-open-product-whatsapp="\$\{escapeHtml\(product\.id \|\| ""\)\}"/);
  assert.doesNotMatch(appSource, /data-report-product="\$\{product\.id\}"/);
  assert.doesNotMatch(appSource, /data-open-product="\$\{item\.id\}"/);
  assert.doesNotMatch(appSource, /querySelector\(`\[data-gallery-stage="\$\{targetId\}/);
});

test("shared DOM helper blocks unsafe attributes before setAttribute", () => {
  const root = path.resolve(__dirname, "..");
  const helperSource = fs.readFileSync(path.join(root, "src", "components", "dom-helpers.js"), "utf8");
  const bundleSource = fs.readFileSync(path.join(root, "winga-modules.js"), "utf8");

  [helperSource, bundleSource].forEach((source) => {
    assert.match(source, /function isUnsafeAttribute\(key, value\)/);
    assert.match(source, /name\.startsWith\("on"\) \|\| name === "srcdoc"/);
    assert.match(source, /if \(!URL_ATTRIBUTE_NAMES\.has\(name\)\)/);
    assert.match(source, /new URL\(String\(value \|\| ""\)/);
    assert.match(source, /\["https:", "http:"\]\.includes\(url\.protocol\)/);
    assert.match(source, /value !== undefined && value !== null && !isUnsafeAttribute\(key, value\)/);
  });
});

test("global localization runtime is modular, fail-soft, and off the critical path", () => {
  const runtimeSource = fs.readFileSync(path.join(__dirname, "..", "src", "localization", "runtime.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(__dirname, "..", "backend", "server.js"), "utf8");
  const intelligenceSource = fs.readFileSync(path.join(__dirname, "..", "backend", "intelligence-platform.js"), "utf8");
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(runtimeSource, /createRuntime/);
  assert.match(runtimeSource, /languagechange/);
  assert.match(runtimeSource, /persistRemotePreference/);
  assert.match(runtimeSource, /savePreference/);
  assert.match(serverSource, /url\.pathname === "\/api\/users\/me\/locale-preference"/);
  assert.match(serverSource, /code: "locale_preference_conflict"/);
  assert.match(runtimeSource, /Intl\.NumberFormat/);
  assert.match(runtimeSource, /function formatPrice\(value, currencyContext/);
  assert.match(appSource, /function formatPrice\(amount, currencyContext/);
  assert.doesNotMatch(appSource, /`TSh \$\{/);
  assert.match(runtimeSource, /root\.dir = context\.direction === "rtl"/);
  assert.match(runtimeSource, /directionOf\(locale\)/);
  assert.match(runtimeSource, /direction: directionOf\(locale\)/);
  assert.match(serverSource, /url\.pathname === "\/api\/global-context"/);
  assert.ok(
    serverSource.indexOf("let store = migrateLegacyStore")
      < serverSource.indexOf("url.pathname === \"/api/global-context\"")
  );
  assert.match(serverSource, /public, max-age=300, stale-while-revalidate=3600/);
  assert.match(intelligenceSource, /marketCountry:/);
  assert.match(intelligenceSource, /timezone:/);
  assert.match(appSource, /requestIdleCallback\(hydrate, \{ timeout: 4000 \}\)/);
});

test("translation runtime interpolates upload counts in every supported catalog", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/localization/runtime.js"), "utf8");
  const target = { WingaModules: {}, setTimeout() {}, localStorage: { getItem: () => null, setItem() {} } };
  vm.runInNewContext(source, { window: target, Intl });
  const runtime = target.WingaModules.localization.createRuntime({ window: target,
    fetchCatalog: async locale => JSON.parse(fs.readFileSync(path.join(__dirname, "../src/localization/catalogs", locale + ".json"), "utf8")) });
  for (const locale of ["en", "sw", "fr", "ar"]) {
    await runtime.loadCatalog(locale);
    const message = runtime.translate("upload.maxImages", { count: 5 });
    assert.equal(message.includes("{count}"), false, locale);
    assert.equal(message.includes("5"), true, locale);
  }
});

test("upload errors distinguish retryable server failures from network timeouts", () => {
  const source = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
  const scope = { translateUi: key => key };
  vm.createContext(scope);
  vm.runInContext(source.slice(source.indexOf("function getFriendlyProductUploadErrorMessage("), source.indexOf("function normalizeProductLookupKey(")), scope);
  const explain = scope.getFriendlyProductUploadErrorMessage;
  assert.equal(explain({ status: 500, code: "http_500", retryable: true }), "upload.friendlyServer");
  assert.equal(explain({ status: 503, code: "http_503", retryable: true }), "upload.friendlyServer");
  assert.equal(explain({ status: 429, retryable: true }), "upload.friendlyRateLimited");
  assert.equal(explain({ code: "timeout", retryable: true }), "upload.friendlyNetwork");
  assert.equal(explain({ code: "network", retryable: true }), "upload.friendlyNetwork");
  assert.equal(explain({ status: 400, message: "Invalid category" }), "Invalid category");
});

test("returning browsers load current translations without discarding their catalog cache", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/localization/runtime.js"), "utf8");
  const cache = new Map([["/src/localization/catalogs/en.json", { schemaVersion: 1, version: "old", locale: "en", messages: {} }]]);
  const requests = [];
  function create(build) {
    const target = { WingaModules: {}, setTimeout() {}, localStorage: { getItem: () => null, setItem() {} },
      document: { documentElement: { dataset: {} }, querySelector: selector => selector === 'meta[name="winga-build"]' ? {content: build} : null, querySelectorAll: () => [] },
      CustomEvent: class { constructor(type, options) { this.type=type;this.detail=options.detail; } }, dispatchEvent() {},
      fetch: async url => { requests.push(url);if(!cache.has(url))cache.set(url,{schemaVersion:1,version:build,locale:'en',messages:{'growth.shareHeadline':'Find together '+build}});
        return {ok:true,json:async()=>cache.get(url)}; }
    };
    vm.runInNewContext(source, { window: target, Intl });
    return target.WingaModules.localization.createRuntime({ window: target });
  }
  const first = create('20261013160000');await first.loadCatalog('en');await first.loadCatalog('en');
  assert.equal(first.translate('growth.shareHeadline'), 'Find together 20261013160000');
  assert.equal(requests.length, 1, 'Same release reuses its loaded catalog');
  const next = create('20261013160100');await next.loadCatalog('en');
  assert.equal(next.translate('growth.shareHeadline'), 'Find together 20261013160100');
  assert.equal(cache.has('/src/localization/catalogs/en.json'), true, 'Older cache is preserved');
  const invalid = create('bad&redirect=https://example.invalid');await invalid.loadCatalog('en');
  assert.equal(requests.at(-1), '/src/localization/catalogs/en.json');
});

test("global translation catalogs are versioned, validated, cached, and fail soft", () => {
  const runtimeSource = fs.readFileSync(path.join(__dirname, "..", "src", "localization", "runtime.js"), "utf8");
  const indexSource = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const hardcodedGateSource = fs.readFileSync(path.join(__dirname, "..", "scripts", "check-hardcoded-ui-strings.js"), "utf8");
  const hardcodedBaseline = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "scripts", "hardcoded-ui-baseline.json"), "utf8"));
  const english = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "localization", "catalogs", "en.json"), "utf8"));
  const swahili = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "localization", "catalogs", "sw.json"), "utf8"));

  assert.equal(english.schemaVersion, 1);
  assert.equal(swahili.schemaVersion, 1);
  assert.match(hardcodedGateSource, /New or modified hard-coded user-visible strings detected/);
  assert.match(hardcodedGateSource, /Existing debt may decrease only/);
  assert.equal(hardcodedBaseline.schemaVersion, 1);
  assert.ok(Number.isInteger(hardcodedBaseline.count));
  assert.equal(hardcodedBaseline.count, 0);
  assert.deepEqual(hardcodedBaseline.entries, []);
  assert.match(hardcodedGateSource, /heading\|eyebrow\|label\|helpText/);
  assert.match(english.version, /^2026\./);
  assert.equal(english.locale, "en");
  assert.equal(swahili.locale, "sw");
  assert.deepEqual(Object.keys(english.messages).sort(), Object.keys(swahili.messages).sort());
  const french = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "localization", "catalogs", "fr.json"), "utf8"));
  const arabic = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "src", "localization", "catalogs", "ar.json"), "utf8"));
  assert.deepEqual(Object.keys(english.messages).sort(), Object.keys(french.messages).sort());
  assert.deepEqual(Object.keys(english.messages).sort(), Object.keys(arabic.messages).sort());
  assert.equal(arabic.messages["marketplace.resultsCount"].other.includes("{count}"), true);
  assert.match(runtimeSource, /createFallbackChain/);
  assert.match(runtimeSource, /Intl\.PluralRules/);
  assert.match(runtimeSource, /resolveMessage/);
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const sessionSource = fs.readFileSync(path.join(__dirname, "..", "src", "auth", "session-runtime.js"), "utf8");
  assert.match(appSource, /function translateUi/);
  assert.match(appSource, /translateUi\("feed\.loading"/);
  assert.match(appSource, /translateUi\("auth\.recoverPassword"/);
  assert.match(appSource, /translateUi\("product\.sellerOnlyPost"/);
  assert.match(appSource, /translateUi\("product\.imageRequired"/);
  assert.match(appSource, /const existingImages = existingProduct\s*\?\s*\(existingProduct\.images \|\| \[existingProduct\.image\]\.filter\(Boolean\)\)\s*:\s*\[\]/);
  assert.match(appSource, /preparedImages\.length === selectedFiles\.length/);
  assert.match(appSource, /translateUi\("search\.imageFailed"/);
  assert.match(appSource, /translateUi\("share\.readyTitle"/);
  assert.match(appSource, /translateUi\("order\.referenceSubmittedTitle"/);
  assert.match(appSource, /translateUi\("order\.alreadySubmittedBody"/);
  assert.match(appSource, /translateUi\("purchase\.accountRequiredTitle"/);
  assert.match(appSource, /translateUi\("purchase\.paymentNumberMissingBody"/);
  assert.match(appSource, /translateUi\("trust\.reportSubmittedTitle"/);
  assert.match(appSource, /translateUi\(option\.translationKey/);
  assert.match(appSource, /canonicalLabel: "Fake or misleading item"/);
  assert.match(appSource, /reason: chosenReason\?\.canonicalLabel/);
  const chatControllerSource = fs.readFileSync(path.join(__dirname, "..", "src", "chat", "controller.js"), "utf8");
  assert.match(appSource, /translate: translateUi/);
  assert.match(chatControllerSource, /chat\.duplicatePending/);
  assert.match(chatControllerSource, /chat\.offlineSavedStatus/);
  assert.match(chatControllerSource, /order\.paymentRejectedSuccess/);
  assert.match(chatControllerSource, /product\.soldOutConfirm/);
  assert.match(chatControllerSource, /typeof deps\.translate === "function"/);
  const profileControllerSource = fs.readFileSync(path.join(__dirname, "..", "src", "profile", "controller.js"), "utf8");
  assert.match(profileControllerSource, /profile\.paymentNumberRequiredTitle/);
  assert.match(profileControllerSource, /session\.revokeFailedBody/);
  const profileUiSource = fs.readFileSync(path.join(__dirname, "..", "src", "profile", "ui.js"), "utf8");
  assert.match(profileUiSource, /data-profile-language-select/);
  assert.match(profileControllerSource, /setLocalizationLanguage/);
  assert.match(appSource, /getLocalizationContext: \(\) => globalLocalizationRuntime/);
  assert.match(profileControllerSource, /typeof deps\.translate === "function"/);
  assert.match(sessionSource, /translate\("auth\.staffSessionExpired"/);
  assert.match(runtimeSource, /Promise\.allSettled/);
  assert.match(runtimeSource, /catalogRequests = new Map/);
  assert.match(runtimeSource, /generation !== catalogGeneration/);
  assert.match(runtimeSource, /data-winga-i18n-fallback/);
  assert.match(runtimeSource, /ALLOWED_ATTRIBUTES/);
  assert.match(runtimeSource, /MutationObserverCtor/);
  assert.match(runtimeSource, /STATIC_SELECTOR_KEYS/);
  assert.match(runtimeSource, /bindStaticTranslationKeys/);
  assert.match(runtimeSource, /closest\?\.\("\[data-winga-i18n-lock\]"/);
  assert.match(runtimeSource, /winga:i18n-missing-key/);
  const validatorSource = fs.readFileSync(path.join(__dirname, "..", "scripts", "validate-localization-catalogs.js"), "utf8");
  assert.match(validatorSource, /suspectedMojibake/);
  assert.doesNotMatch(runtimeSource, /console\.(?:log|warn|error)/);
  assert.match(indexSource, /data-winga-i18n="auth\.signIn" data-winga-i18n-lock/);
  assert.match(indexSource, /data-winga-i18n="marketplace\.trending"/);
  assert.match(indexSource, /data-winga-i18n-attr="placeholder"/);
  const serviceWorkerSource = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  assert.match(serviceWorkerSource, /\/src\/localization\/catalogs\/en\.json/);
  assert.match(serviceWorkerSource, /url\.pathname\.startsWith\("\/src\/localization\/catalogs\/"\)/);
  assert.match(serviceWorkerSource, /event\.waitUntil\(refresh\.catch/);
});

test("api writes attach a CSRF token before sending state-changing requests", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const apiRuntimeSource = fs.readFileSync(path.join(root, "src", "api", "runtime.js"), "utf8");
  const registrySource = fs.readFileSync(path.join(root, "src", "core", "module-registry.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const indexSource = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const backendSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");

  assert.match(registrySource, /window\.WingaModules\.api = window\.WingaModules\.api \|\| \{\};/);
  assert.match(apiRuntimeSource, /window\.WingaModules\.api\.createApiRuntime = createApiRuntime;/);
  assert.match(apiRuntimeSource, /function isUnsafeApiMethod\(method = "GET"\)/);
  assert.match(apiRuntimeSource, /\/auth\/csrf-token/);
  assert.doesNotMatch(dataSource, /document\.cookie/);
  assert.doesNotMatch(dataSource, /Authorization: `Bearer/);
  assert.doesNotMatch(dataSource, /stillStoredSession\?\.token/);
  assert.match(apiRuntimeSource, /headers\.set\("X-CSRF-Token", await fetchCsrfTokenForRequest\(url\)\)/);
  assert.match(apiRuntimeSource, /response\.status === 403 && errorCode === "csrf_failed" && !hasRetriedCsrf/);
  assert.match(apiRuntimeSource, /code: errorCode \|\| `http_\$\{response\.status\}`/);
  assert.match(dataSource, /window\.WingaModules\?\.api\?\.createApiRuntime/);
  assert.match(dataSource, /function fetchJson\(url, options\) \{\s+return getApiRuntimeTools\(\)\.fetchJson\(url, options\);/);
  assert.ok(buildSource.indexOf('"src/api/runtime.js"') < buildSource.indexOf('"src/config/categories.js"'));
  assert.ok(indexSource.indexOf("/winga-modules.js") < indexSource.indexOf("/data-service.js"));
  assert.match(backendSource, /const CSRF_COOKIE_NAME = "winga_csrf"/);
  assert.match(backendSource, /function buildSelfSessionPayload\(user, options = \{\}\)/);
  assert.doesNotMatch(backendSource, /payload\.token = token/);
  assert.match(backendSource, /function buildCsrfCookieHeader\(token, req\)[\s\S]*"HttpOnly"/);
  assert.match(backendSource, /function buildAuthCookieHeader\(token, req\)[\s\S]*"Priority=High"/);
  assert.match(backendSource, /function buildClearAuthCookieHeader\(req\)[\s\S]*"Expires=Thu, 01 Jan 1970 00:00:00 GMT"/);
  assert.match(backendSource, /function buildCsrfCookieHeader\(token, req\)[\s\S]*"Priority=High"/);
  assert.match(backendSource, /const AUTH_COOKIE_SAMESITE = normalizeCookieSameSite\(process\.env\.AUTH_COOKIE_SAMESITE \|\| "Lax"\)/);
  assert.match(backendSource, /function getAuthCookieSameSite\(\) \{\s+return AUTH_COOKIE_SAMESITE;\s+\}/);
  assert.match(backendSource, /const SESSION_ROTATION_INTERVAL_MS = 30 \* 60 \* 1000/);
  assert.match(backendSource, /const SESSION_MAX_ACTIVE_PER_USER = 5/);
  assert.match(backendSource, /const SUSPICIOUS_LOGIN_MAX_FAILURES = 4/);
  assert.match(backendSource, /const STEP_UP_CONTEXT_CHANGE_THRESHOLD = 2/);
  assert.match(backendSource, /const SESSION_MFA_POLICY = String\(process\.env\.SESSION_MFA_POLICY \|\| "optional"\)/);
  assert.match(backendSource, /const SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL = String\(process\.env\.SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL \|\| ""\)/);
  assert.match(backendSource, /const SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET = String\(process\.env\.SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET \|\| ""\)/);
  assert.match(backendSource, /function normalizeSessionRecord\(session = \{\}, user = null\)/);
  assert.match(backendSource, /function replaceUserSessions\(store, username, nextSession\)/);
  assert.match(backendSource, /SESSION_MAX_ACTIVE_PER_USER - 1/);
  assert.match(backendSource, /function shouldRotateSession\(session\)/);
  assert.match(backendSource, /function refreshSessionRecord\(session, req = null, options = \{\}\)/);
  assert.match(backendSource, /function sanitizeSessionForAdmin\(session = \{\}\)/);
  assert.match(backendSource, /function sanitizeSessionForSelf\(session = \{\}, currentToken = ""\)/);
  assert.match(backendSource, /function evaluateSessionRisk\(session = \{\}, req = null\)/);
  assert.match(backendSource, /function buildSessionPolicyPayload\(\)/);
  assert.match(backendSource, /async function buildSessionAuditTrail\(username = "", options = \{\}\)/);
  assert.match(backendSource, /function buildExternalSessionSecurityEvent\(\{ event, userId, session = \{\}, req = null, risk = null, metadata = \{\} \}\)/);
  assert.match(backendSource, /function dispatchSessionSecurityEvent\(eventPayload = \{\}\)/);
  assert.match(backendSource, /"X-Winga-Session-Security-Secret": SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET/);
  assert.match(backendSource, /function buildSessionSecurityPayload\(session = \{\}, req = null\)/);
  assert.match(backendSource, /version: "session-security-v1"/);
  assert.match(backendSource, /mfa:\s*\{/);
  assert.match(backendSource, /externalWebhookConfigured: Boolean\(SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL\)/);
  assert.match(backendSource, /url\.pathname === "\/api\/auth\/sessions"/);
  assert.match(backendSource, /auditTrail = await buildSessionAuditTrail\(user\.username/);
  assert.match(backendSource, /policy: buildSessionPolicyPayload\(\)/);
  assert.match(backendSource, /url\.pathname === "\/api\/auth\/step-up"/);
  assert.match(backendSource, /const nextSessions = replaceUserSessions\(store, createdUser\.username, session\)/);
  assert.match(backendSource, /const nextSessions = replaceUserSessions\(store, freshUser\.username, session\)/);
  assert.match(backendSource, /event: "session_rotated"/);
  assert.match(backendSource, /url\.pathname === "\/api\/admin\/sessions"/);
  assert.match(backendSource, /admin_session_revoked/);
  assert.match(backendSource, /session_context_step_up_required/);
  assert.match(backendSource, /dispatchSessionSecurityEvent\(buildExternalSessionSecurityEvent/);
  assert.match(backendSource, /function getSuspiciousLoginStatus\(req, identifier = "", scope = "public"\)/);
  assert.match(backendSource, /postgresStore\?\.readSuspiciousLoginAttempts/);
  assert.match(backendSource, /event: "login_throttled"/);
  assert.doesNotMatch(backendSource, /sessions: \[\.\.\.store\.sessions, session\]/);
  assert.doesNotMatch(backendSource, /sessions: \[\.\.\.nextSessions, session\]/);
  assert.match(backendSource, /const RAW_CSRF_SECRET = String\(process\.env\.CSRF_SECRET \|\| ""\)\.trim\(\)/);
  assert.doesNotMatch(backendSource, /process\.env\.CSRF_SECRET\s*\|\|\s*process\.env\.PAYMENT_WEBHOOK_SECRET/);
  assert.match(backendSource, /function validateCsrfRequest\(req, pathname = ""\)/);
  assert.match(backendSource, /const ALLOW_LEGACY_BEARER_AUTH = NODE_ENV !== "production"/);
  assert.match(backendSource, /if \(!ALLOW_LEGACY_BEARER_AUTH\) \{\s*return "";\s*\}/);
  assert.match(backendSource, /const isSensitiveResponse = statusCode >= 400 \|\| hasAuthCredentials \|\| setsCookie/);
  assert.match(backendSource, /"Cache-Control": isSensitiveResponse \? "no-store" : "no-cache"/);
  assert.match(backendSource, /function derivePasswordHashAsync\(password, salt\)/);
  assert.match(backendSource, /password: await createPasswordHashAsync\(payload\.password\)/);
  assert.match(backendSource, /await verifyPasswordAsync\(payload\.password, user\.password\)/);
  assert.match(backendSource, /function isServerToServerWebhookPath\(pathname = ""\)/);
  assert.match(backendSource, /pathname === "\/api\/payments\/webhook"/);
  assert.match(backendSource, /url\.pathname === "\/api\/auth\/csrf-token"/);
  assert.match(backendSource, /function validateUnsafeApiOrigin\(req, pathname = ""\)/);
  assert.match(backendSource, /req\.headers\["sec-fetch-site"\]/);
  assert.match(backendSource, /fetchSite === "cross-site"/);
  assert.match(backendSource, /isServerToServerWebhookPath\(pathname\)/);
  assert.match(backendSource, /code: "origin_not_allowed"/);
  assert.match(backendSource, /"Access-Control-Allow-Headers"] = "Content-Type, X-CSRF-Token, X-Winga-CSRF-Token, X-Winga-Audience-Id, X-Winga-Crypto-Proof, Idempotency-Key"/);
  assert.doesNotMatch(backendSource, /"Access-Control-Allow-Headers"] = "Content-Type, Authorization/);
  assert.match(backendSource, /function validateJsonRequestContentType\(req, pathname\)/);
  assert.match(backendSource, /requiresJsonRequestBody\(req, pathname\)/);
  assert.match(backendSource, /function isBodylessApiActionPath\(method, pathname\)/);
  assert.match(backendSource, /\/api\\\/admin\\\/promotions\\\/\[\^\/]\+\\\/disable/);
  assert.match(backendSource, /const RATE_LIMIT_MAX_BUCKETS = 5000/);
  assert.match(backendSource, /const READ_RATE_LIMIT_RULES = \{/);
  assert.match(backendSource, /"\/api\/products": \{ limit: 240, windowMs: RATE_LIMIT_WINDOW_MS \}/);
  assert.match(backendSource, /"\/api\/analytics\/summary": \{ limit: 30, windowMs: RATE_LIMIT_WINDOW_MS \}/);
  assert.match(backendSource, /function pruneRateLimitStore\(now = Date\.now\(\)\)/);
  assert.match(backendSource, /function getRateLimitRule\(pathname, method = "GET"\)/);
  assert.match(backendSource, /normalizedMethod === "GET" && READ_RATE_LIMIT_RULES\[pathname\]/);
  assert.match(backendSource, /normalizedMethod === "GET" && pathname\.startsWith\("\/api\/products\/"\)/);
  assert.match(backendSource, /async function evaluateRateLimit\(req, store\)/);
  assert.match(backendSource, /postgresStore\?\.recordApiRateLimitHit/);
  assert.match(backendSource, /storage: "postgres"/);
  assert.match(backendSource, /function evaluateMemoryRateLimit\(key, rule, now = Date\.now\(\)\)/);
  assert.match(backendSource, /"Retry-After": String\(rateLimitStatus\.retryAfterSeconds \|\| 60\)/);
  assert.match(backendSource, /code: "rate_limited"/);
  assert.match(backendSource, /code: "unsupported_media_type"/);
  assert.match(backendSource, /error\.code = "INVALID_JSON"/);
  assert.match(backendSource, /code: "invalid_json"/);
});

test("session security relay is isolated from frontend and validates webhook events", () => {
  const root = path.resolve(__dirname, "..");
  const relaySource = fs.readFileSync(path.join(root, "cloudflare", "session-security-relay.js"), "utf8");
  const relayConfig = fs.readFileSync(path.join(root, "wrangler.session-security.toml"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  assert.match(relayConfig, /name = "winga-session-security-relay"/);
  assert.match(relayConfig, /main = "\.\/cloudflare\/session-security-relay\.js"/);
  assert.match(relayConfig, /binding = "SESSION_SECURITY_DEDUPE"/);
  assert.match(relayConfig, /queue = "winga-session-security-events"/);
  assert.match(relayConfig, /dead_letter_queue = "winga-session-security-events-dlq"/);
  assert.match(relayConfig, /\[\[send_email\]\]/);
  assert.match(relayConfig, /name = "EMAIL"/);
  assert.match(relayConfig, /allowed_sender_addresses = \["security@wingamarket.com"\]/);
  assert.match(relayConfig, /SESSION_SECURITY_EMAIL_ENABLED = "false"/);
  assert.equal(packageJson.scripts["deploy:worker:session-security"], "npx wrangler deploy --config wrangler.session-security.toml");
  assert.match(relaySource, /X-Winga-Session-Security-Secret/i);
  assert.match(relaySource, /SESSION_SECURITY_WEBHOOK_SECRET/);
  assert.match(relaySource, /SESSION_SECURITY_QUEUE\.send/);
  assert.match(relaySource, /SESSION_SECURITY_DEDUPE/);
  assert.match(relaySource, /DEDUPE_TTL_SECONDS/);
  assert.match(relaySource, /RATE_LIMIT_MAX_EVENTS/);
  assert.match(relaySource, /SESSION_SECURITY_OPS_WEBHOOK_URL/);
  assert.match(relaySource, /sendCloudflareEmail/);
  assert.match(relaySource, /env\.EMAIL\.send/);
  assert.match(relaySource, /isCloudflareEmailEnabled/);
  assert.match(relaySource, /EMAIL_PROVIDER_URL/);
  assert.doesNotMatch(relayConfig, /name = "mkubwa"/);
  assert.doesNotMatch(relayConfig, /cloudflare\/intelligence-worker\.js/);
});

test("account recovery relay queues signed OTP delivery without joining the frontend runtime", () => {
  const root = path.resolve(__dirname, "..");
  const relaySource = fs.readFileSync(path.join(root, "cloudflare", "account-recovery-relay.js"), "utf8");
  const relayConfig = fs.readFileSync(path.join(root, "wrangler.account-recovery.toml"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const backendSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");

  assert.match(relayConfig, /name = "winga-account-recovery-relay"/);
  assert.match(relayConfig, /main = "\.\/cloudflare\/account-recovery-relay\.js"/);
  assert.match(relayConfig, /queue = "winga-account-recovery-events"/);
  assert.match(relayConfig, /dead_letter_queue = "winga-account-recovery-events-dlq"/);
  assert.equal(packageJson.scripts["deploy:worker:account-recovery"], "npx wrangler deploy --config wrangler.account-recovery.toml");
  assert.match(relaySource, /x-winga-recovery-secret/i);
  assert.match(relaySource, /crypto\.subtle\.timingSafeEqual/);
  assert.match(relaySource, /ACCOUNT_RECOVERY_QUEUE\.send/);
  assert.match(relaySource, /ACCOUNT_RECOVERY_DEDUPE/);
  assert.match(relaySource, /account-verification-code-v1/);
  assert.match(relaySource, /phone_change/);
  assert.match(backendSource, /CF-Access-Client-Id/);
  assert.match(backendSource, /CF-Access-Client-Secret/);
  assert.match(backendSource, /contentType\.includes\("application\/json"\)/);
  assert.match(backendSource, /relayPayload\?\.ok === true/);
  assert.match(relaySource, /Idempotency-Key/);
  assert.match(relaySource, /message\.retry\(\{ delaySeconds: 30 \}\)/);
  assert.match(relaySource, /event\.suppress/);
  assert.doesNotMatch(relaySource, /console\.log\([^\n]*(?:event\.code|event\.destination)/);
  assert.doesNotMatch(relayConfig, /ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET\s*=/);
  assert.doesNotMatch(relayConfig, /SMS_PROVIDER_TOKEN\s*=/);
  assert.doesNotMatch(relayConfig, /name = "mkubwa"/);
});

test("global profile recovery and seller states use complete locale catalogs", () => {
  const root = path.resolve(__dirname, "..");
  const languages = ["en", "sw", "fr", "ar"];
  const requiredKeys = [
    "profile.storeNameRequiredTitle",
    "profile.sellerUpgradeCompleteTitle",
    "profile.photoUpdatedTitle",
    "profile.analyticsUnavailableTitle",
    "profile.ordersUnavailableTitle",
    "profile.messagesUnavailableTitle",
    "profile.notificationsUnavailableTitle",
    "profile.whatsappCodeSentTitle",
    "profile.whatsappCodeSentBody",
    "profile.whatsappCodePlaceholder",
    "profile.verifyWhatsapp",
    "profile.whatsappCodeRequiredTitle",
    "profile.whatsappCodeRequiredBody",
    "profile.phoneVerifiedBody",
    "profile.whatsappVerificationFailedTitle",
    "profile.whatsappVerificationFailedBody",
    "promotion.unavailableTitle",
    "promotion.openFailedTitle"
  ];
  const controllerSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "profile", "ui.js"), "utf8");
  const profileSource = controllerSource + "\n" + uiSource;
  for (const language of languages) {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "src", "localization", "catalogs", language + ".json"), "utf8"));
    for (const key of requiredKeys) assert.equal(typeof catalog.messages[key], "string", language + " missing " + key);
  }
  for (const key of requiredKeys) {
    const ownerSource = key === "profile.analyticsUnavailableTitle"
      ? fs.readFileSync(path.join(root, "src", "admin", "ui.js"), "utf8")
      : profileSource;
    assert.match(ownerSource, new RegExp(key.replace(/[.]/g, "\\.")));
  }
  assert.doesNotMatch(controllerSource, /loadAnalytics\(/, "Profile no longer owns Analytics loading");
});

test("browser session state does not persist or propagate auth tokens", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");

  assert.match(dataSource, /const \{ token, \.\.\.safeParsedSession \} = parsed;/);
  assert.match(dataSource, /const \{ token, \.\.\.safeSession \} = session;/);
  assert.doesNotMatch(dataSource, /session\?\.token/);
  assert.doesNotMatch(dataSource, /Authorization: `Bearer/);
  assert.doesNotMatch(appSource, /token: typeof session\.token/);
});

test("backend search demand service keeps search intelligence anonymous and aggregate-ready", () => {
  const {
    createSearchDemandService,
    summarizeSearchDemandEvents
  } = require("../backend/search-demand-service.js");
  const service = createSearchDemandService({
    dedupeWindowMs: 60_000,
    maxBatchSize: 10
  });
  const events = service.normalizeBatch({
    events: [{
      query: "White Dresses in Dar es Salaam",
      source: "text",
      category: "fashion-dress",
      color: "white",
      brand: "Private brand",
      buyerId: "buyer-should-not-persist",
      resultCount: 0,
      zeroResult: true,
      noClick: true,
      location: "Dar es Salaam"
    }, {
      query: "White Dresses in Dar es Salaam",
      source: "text",
      category: "fashion-dress",
      color: "white",
      resultCount: 3,
      clickedProductId: "product-1",
      location: "Dar es Salaam"
    }]
  }, {
    clientIp: "203.0.113.42",
    timestamp: "2026-07-04T09:00:00.000Z",
    headers: { "user-agent": "Mozilla/5.0 Mobile" }
  });
  const summary = summarizeSearchDemandEvents(events, { limit: 5 });

  assert.equal(events.length, 2);
  assert.equal(events[0].metadata.anonymous, true);
  assert.equal(events[0].buyerId, undefined);
  assert.equal(events[0].sessionId, undefined);
  assert.equal(events[0].ip, undefined);
  assert.equal(events[0].queryKey, "white-dresses-in-dar-es-salaam");
  assert.equal(events[0].source, "text");
  assert.equal(events[0].zeroResult, true);
  assert.equal(summary.privacy, "anonymous-aggregate-only");
  assert.equal(summary.trendingSearches[0].queryKey, "white-dresses-in-dar-es-salaam");
  assert.equal(summary.zeroResultOpportunities[0].queryKey, "white-dresses-in-dar-es-salaam");
  assert.equal(summary.mostSearchedColors[0].color, "white");
});

test("backend search demand summary suppresses single-audience typing prefixes", () => {
  const { summarizeSearchDemandEvents } = require("../backend/search-demand-service.js");
  const base = {
    detectedCategory: "wanawake-suruali",
    source: "text",
    resultCount: 0,
    zeroResult: true,
    audienceType: "user"
  };
  const summary = summarizeSearchDemandEvents([
    { ...base, query: "sur", queryKey: "sur", audienceKey: "buyer-a" },
    { ...base, query: "suru", queryKey: "suru", audienceKey: "buyer-a" },
    { ...base, query: "suruali", queryKey: "suruali", audienceKey: "buyer-a" },
    { ...base, query: "suruali", queryKey: "suruali", audienceKey: "buyer-b" }
  ], {
    minimumAudienceCount: 2
  });

  assert.deepEqual(summary.trendingSearches.map((item) => item.queryKey), ["suruali"]);
  assert.deepEqual(summary.zeroResultOpportunities.map((item) => item.queryKey), ["suruali"]);
  assert.equal(summary.lowSupplyOpportunities.length, 0);
});

test("backend search demand dedupe separates users sharing one carrier IP", () => {
  const { normalizeSearchDemandSignal } = require("../backend/search-demand-service.js");
  const payload = {
    query: "suruali",
    source: "text",
    resultCount: 0
  };
  const context = {
    clientIp: "203.0.113.42",
    timestamp: "2026-09-14T10:00:00.000Z"
  };
  const first = normalizeSearchDemandSignal({ ...payload, anonymousId: "browser-a" }, context);
  const second = normalizeSearchDemandSignal({ ...payload, anonymousId: "browser-b" }, context);

  assert.notEqual(first.dedupeKey, second.dedupeKey);
  assert.equal(JSON.stringify(first).includes("browser-a"), false);
  assert.equal(JSON.stringify(second).includes("203.0.113.42"), false);
});

test("search demand recording waits for a settled query and flushes before click attribution", () => {
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const recordStart = appSource.indexOf("function recordSearchDemandSignal(");
  const clickStart = appSource.indexOf("function markSearchDemandClick(", recordStart);
  const section = appSource.slice(recordStart, clickStart + 220);

  assert.ok(recordStart >= 0 && clickStart > recordStart);
  assert.match(section, /pendingSearchDemandSignal = \{ \.\.\.details, query, source \}/);
  assert.match(section, /\}, 900\);/);
  assert.match(section, /String\(searchInput\?\.value \|\| ""\)\.trim\(\) === signal\.query/);
  assert.match(section, /function markSearchDemandClick\(productId\) \{\s+flushPendingSearchDemandSignal\(\);/);
  assert.match(appSource, /collector\?\.getPendingEvents\?\.\(25\)/);
  assert.match(appSource, /collector\?\.markSynced\?\.\(batch\.map/);
  assert.match(appSource, /function markActiveSearchDemandNoClick\(\)/);
  assert.match(appSource, /registerAppEvent\(window, "pagehide", \(\) => \{\s+markActiveSearchDemandNoClick\(\);/);
});

test("localized upload errors preserve independent auth fallback scope", () => {
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const authStart = appSource.indexOf("function getFriendlyAuthErrorMessage(");
  const authEnd = appSource.indexOf("function isAdminLoginRoute()", authStart);
  const authSection = appSource.slice(authStart, authEnd);
  assert.ok(authStart >= 0 && authEnd > authStart);
  assert.doesNotMatch(authSection, /resolvedFallbackMessage/);
  assert.match(authSection, /return message \|\| fallbackMessage/);
  assert.match(appSource, /translateUi\("upload\.friendlyNetwork"/);
  assert.match(appSource, /const resolvedFallbackMessage = fallbackMessage \|\| translateUi\("upload\.failed"/);
});

test("localized auth and recovery preserve security and password contracts", () => {
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const authStart = appSource.indexOf("function getFriendlyAuthErrorMessage(");
  const authEnd = appSource.indexOf("function isAdminLoginRoute()", authStart);
  const authSection = appSource.slice(authStart, authEnd);
  assert.ok(authStart >= 0 && authEnd > authStart);
  assert.match(authSection, /status === 401 \|\| status === 403/);
  assert.match(authSection, /return message \|\| fallbackMessage/);
  assert.match(appSource, /translateUi\("auth\.passwordMinLength", \{ min: passwordMinLength \}/);
  assert.match(appSource, /translateUi\("auth\.recoveryChallengeMissing"/);
  assert.match(appSource, /translateUi\("auth\.recoveryCompleteFailed"/);
  assert.match(appSource, /completePasswordRecovery\(\{/);
  assert.match(appSource, /auth\.searchAccountRequired/);
  assert.match(appSource, /auth\.productAccessPrompt/);
  assert.match(appSource, /auth\.whatsappPrompt/);
  assert.match(appSource, /cancelPendingSessionRestore\("public_signup_started"\)/);
});


test("localized admin and recovery states preserve access and recovery contracts", () => {
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const sessionSource = fs.readFileSync(path.join(__dirname, "..", "src", "auth", "session-runtime.js"), "utf8");
  assert.match(appSource, /translateUi\("startup\.refreshAction"/);
  assert.match(appSource, /reloadButton\.addEventListener\("click", \(\) => window\.location\.reload\(\)\)/);
  assert.match(appSource, /translateUi\("upload\.offlineDraftBody"/);
  assert.match(appSource, /saveProductUploadDraft\(\);/);
  assert.match(appSource, /translateUi\("admin\.loginRequiredTitle"/);
  assert.match(appSource, /window\.WingaDataLayer\.adminLogin/);
  assert.match(appSource, /isStaffRole\(user\.role\)/);
  assert.match(sessionSource, /translate\("admin\.accessOnlyTitle"/);
  assert.match(sessionSource, /isAdminLoginRoute\(\) && !isStaffRole\(session\.role\)/);
});


test("localized admin operations preserve audited moderation controls", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "admin", "controller.js"), "utf8");
  assert.match(source, /admin\.verifySellerConfirm/);
  assert.match(source, /admin\.banUserConfirm/);
  assert.match(source, /admin\.deleteUserConfirm/);
  assert.match(source, /admin\.fraudReviewReasonHelp/);
  assert.match(source, /admin\.messageEvidenceAccessTitle/);
  assert.match(source, /deps\.confirmAction\(t\(/);
  assert.match(source, /data-admin-investigation-reason/);
  assert.match(source, /data-admin-message-review-reason/);
  assert.match(source, /dedupeAdminRecords\(pendingProducts, \(item\) => item\?\.id\)/);
  assert.match(source, /captureError\?\.\("admin_surface_partial_load_failed"/);
});

test("localized admin promotions preserve moderation actions in every locale", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "admin", "controller.js"), "utf8");
  const requiredKeys = ["admin.promotionSeller", "admin.approvePromotionAction", "admin.promotionCountTotal", "admin.statusAll", "admin.promotionsLoadFailed", "admin.promotionsFilterEmpty", "admin.promotionsTitle"];
  for (const locale of ["en", "sw", "fr", "ar"]) {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "src", "localization", "catalogs", `${locale}.json`), "utf8"));
    requiredKeys.forEach((key) => assert.equal(typeof catalog.messages[key], "string", `${locale} missing ${key}`));
  }
  requiredKeys.forEach((key) => assert.match(source, new RegExp(key.replace(/[.]/g, "\\."))));
  assert.match(source, /adminPromotionReview: promotion\.id/);
  assert.match(source, /adminPromotionStatus: "active"/);
  assert.match(source, /adminPromotionDisable: promotion\.id/);
});


test("payment intent UI is modular and preserves commerce submission ownership", () => {
  const registry = fs.readFileSync(path.join(__dirname, "..", "src", "core", "module-registry.js"), "utf8");
  const moduleSource = fs.readFileSync(path.join(__dirname, "..", "src", "commerce", "payment-intent-ui.js"), "utf8");
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(__dirname, "..", "scripts", "build-vercel-static.js"), "utf8");
  assert.match(registry, /WingaModules.commerce/);
  assert.match(moduleSource, /createPaymentIntentContent/);
  assert.match(moduleSource, /order.safetyTitle/);
  assert.match(appSource, /createPaymentIntentUiModule/);
  assert.match(appSource, /WingaDataLayer.createOrder/);
  assert.match(appSource, /paymentIntentSubmissionRegistry/);
  assert.ok(buildSource.indexOf('"src/products/actions.js"') < buildSource.indexOf('"src/commerce/payment-intent-ui.js"'));
  assert.ok(buildSource.indexOf('"src/commerce/payment-intent-ui.js"') < buildSource.indexOf('"src/chat/ui.js"'));
});

test("localized request box preserves buyer gating and message delivery", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "requests", "request-box.js"), "utf8");
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(source, /requests\.accountRequiredTitle/);
  assert.match(source, /requests\.clearConfirm/);
  assert.match(source, /requests\.queuedTitle/);
  assert.match(source, /deps\.sendMessage\(\{/);
  assert.match(source, /messageType: group\.items\.length > 1/);
  assert.match(source, /data-request-send/);
  assert.match(appSource, /createRequestBoxModule\(\{[\s\S]*translate: translateUi/);
});
test("localized marketplace cards preserve feed and gallery contracts", () => {
  const uiSource = fs.readFileSync(path.join(__dirname, "..", "src", "marketplace", "ui.js"), "utf8");
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(uiSource, /deps\.translate/);
  assert.match(uiSource, /seller\.verifiedSeller/);
  assert.match(uiSource, /favorite\.likeActive/);
  assert.match(uiSource, /product\.soldOut/);
  assert.match(uiSource, /marketplace\.catalogSuggestions/);
  assert.match(uiSource, /data-feed-gallery-track/);
  assert.match(uiSource, /data-promote-product/);
  assert.match(appSource, /translate: translateUi/);
});

test("localized category and chat accessibility labels preserve interaction contracts", () => {
  const root = path.resolve(__dirname, "..");
  const categorySource = fs.readFileSync(path.join(root, "src", "categories", "ui.js"), "utf8");
  const chatSource = fs.readFileSync(path.join(root, "src", "chat", "ui.js"), "utf8");
  const navigationSource = fs.readFileSync(path.join(root, "src", "navigation", "controller.js"), "utf8");
  const requiredKeys = ["categories.browseAria", "categories.closeAria", "categories.backToMainAria", "categories.viewAll", "chat.closeAria", "auth.productAccessPrompt"];
  for (const locale of ["en", "sw", "fr", "ar"]) {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "src", "localization", "catalogs", `${locale}.json`), "utf8"));
    requiredKeys.forEach((key) => assert.equal(typeof catalog.messages[key], "string", `${locale} missing ${key}`));
  }
  assert.match(categorySource, /deps\.translate/);
  assert.match(categorySource, /data-mobile-category-back/);
  assert.match(chatSource, /chat\.closeAria/);
  assert.match(chatSource, /data-close-context-chat/);
  assert.match(navigationSource, /auth\.productAccessPrompt/);
  assert.match(navigationSource, /intent: \{ type: "focus-product", productId \}/);
});
test("localized profile surfaces preserve account and commerce contracts", () => {
  const uiSource = fs.readFileSync(path.join(__dirname, "..", "src", "profile", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(__dirname, "..", "src", "profile", "controller.js"), "utf8");
  assert.match(uiSource, /profile\.sellerRegistrationTitle/);
  assert.match(uiSource, /profile\.sellerUpgradeGuidance/);
  assert.match(controllerSource, /session\.revokeConfirm/);
  assert.match(controllerSource, /profile\.renderFailed/);
  assert.match(controllerSource, /data-profile-products-load-more/);
  assert.match(controllerSource, /hydrateSellerProducts/);
  assert.match(controllerSource, /updateUserProfile/);
});

test("Winga account identity is person-first while selling remains a capability", () => {
  const root = path.resolve(__dirname, "..");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const sellerGuard = dataSource.match(/function assertSellerAccess\(\) \{([\s\S]*?)\n  \}/)[1];
  const checkRole = role => Function("isBuyerCapableRole", "getCurrentSessionRole", sellerGuard)(value => value === "buyer" || value === "seller", () => role);
  ["buyer", "seller"].forEach(role => assert.doesNotThrow(() => checkRole(role)));
  ["", "guest", "admin", "moderator", "unknown"].forEach(role => assert.throws(() => checkRole(role)));
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const profileSource = fs.readFileSync(path.join(root, "src", "profile", "ui.js"), "utf8");
  const profileControllerSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const adminSource = fs.readFileSync(path.join(root, "src", "admin", "controller.js"), "utf8");

  assert.match(appSource, /role: "buyer",/);
  assert.match(profileSource, /profile\.wingaAccount/);
  assert.match(profileSource, /context\.hasSellingActivity/);
  assert.match(profileControllerSource, /profile\.accountResultsMeta/);
  assert.equal(profileControllerSource.includes("isBuyerOnly"), false);
  assert.equal(adminSource.includes('adminUserAction: "makeBuyer"'), false);
  assert.equal(adminSource.includes('adminUserAction: "makeSeller"'), false);
});

test("product commerce actions use capabilities and never message the current user", () => {
  const context = { window: { WingaModules: { products: {} } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "src/products/actions.js"), "utf8"), context);
  for (const role of ["buyer", "seller", "admin", "moderator", ""]) {
    const capable = role === "buyer" || role === "seller";
    const actions = context.window.WingaModules.products.createProductActionsModule({
      getCurrentUser: () => role ? "me" : "", getCurrentSession: () => ({ role }),
      canUseBuyerFeatures: () => capable, canRepostProduct: () => true
    });
    const own = { id: "own", uploadedBy: "me", status: "approved" };
    const other = { id: "other", uploadedBy: "another", status: "approved" };
    assert.equal(actions.renderProductActionGroup(other).includes('data-detail-repost="other"'), capable);
    assert.equal(actions.renderMessageSellerButton(own).includes('data-open-own-messages="own"'), capable);
    if (role) assert.equal(actions.renderMessageSellerButton(own).includes("data-chat-product"), false);
  }
});

test("social graph observability is canonical and aggregate-only", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");

  ["follow_created", "follow_removed", "suggested_follow_impression", "suggested_follow_accept", "profile_from_follow_click"]
    .forEach((eventName) => assert.equal(serverSource.includes(`"${eventName}"`), true));
  assert.equal((serverSource.match(/recordSocialAggregate\(/g) || []).length >= 5, true);
  assert.match(serverSource, /readSocialAnalyticsSummary/);
  assert.equal(appSource.includes("profileUsername: safeUsername"), false);
  assert.equal(appSource.includes("followedUsername: username"), false);
});

test("localized product detail preserves continuation, gallery, demand, and review contracts", () => {
  const uiSource = fs.readFileSync(path.join(__dirname, "..", "src", "product-detail", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(__dirname, "..", "src", "product-detail", "controller.js"), "utf8");
  const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
  assert.match(uiSource, /detail\.backAria/);
  assert.match(uiSource, /demand\.notifyAvailable/);
  assert.match(uiSource, /data-demand-action/);
  assert.match(uiSource, /renderFeedGalleryMarkup/);
  assert.match(uiSource, /data-product-detail-continuous-anchor/);
  assert.match(controllerSource, /review\.sentTitle/);
  assert.match(controllerSource, /loadDetailContinuationProducts/);
  assert.match(controllerSource, /detailContinuousRuntime\.observer\.observe/);
  assert.match(controllerSource, /deps\.dataLayer\.recordDemand/);
  assert.match(controllerSource, /deps\.dataLayer\.createReview/);
  assert.match(appSource, /createProductDetailUiModule\(\{[\s\S]*?translate: translateUi/);
  assert.match(appSource, /createProductDetailControllerModule\(\{[\s\S]*?translate: translateUi/);
});

test("video playback emits bounded lifecycle intelligence without exposing provider identity", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const observers = [];
  const metrics = [];
  const documentListeners = new Map();
  let player = null;
  let clock = 1000;

  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      observers.push(this);
    }
    observe() {}
    unobserve() {}
  }

  class FakeHls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest", LEVELS_UPDATED: "levels" };
    static isSupported() { return true; }
    constructor() { this.handlers = new Map(); this.levels = [{ bitrate: 400000 }]; }
    on(type, handler) { this.handlers.set(type, handler); }
    loadSource() {}
    attachMedia() { this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.(); }
    destroy() {}
  }

  function createVideo() {
    const listeners = new Map();
    return {
      dataset: {},
      paused: true,
      readyState: 4,
      muted: true,
      volume: 1,
      currentTime: 0,
      duration: 10,
      setAttribute: () => {},
      removeAttribute: () => {},
      load: () => {},
      addEventListener(type, handler, options = {}) {
        const handlers = listeners.get(type) || [];
        handlers.push({ handler, once: options?.once === true });
        listeners.set(type, handlers);
      },
      dispatch(type) {
        const handlers = (listeners.get(type) || []).slice();
        handlers.forEach((entry) => entry.handler());
        listeners.set(type, handlers.filter((entry) => !entry.once));
      },
      play() {
        this.paused = false;
        this.dispatch("play");
        this.dispatch("playing");
        return Promise.resolve();
      },
      pause() {
        if (this.paused) return;
        this.paused = true;
        this.dispatch("pause");
      },
      remove() { player = null; }
    };
  }

  const card = {
    dataset: { openProduct: "product-video-observed" },
    querySelector(selector) {
      return selector.includes("data-video-playback-engaged")
        && node.dataset.videoPlaybackEngaged === "true"
        ? node
        : null;
    }
  };
  const classes = new Set();
  const node = {
    dataset: { videoProviderId: "private-provider-id", videoTitle: "Observed video", videoContentType: "reel" },
    isConnected: true,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle(name, force) { if (force) classes.add(name); else classes.delete(name); },
      contains: (name) => classes.has(name)
    },
    setAttribute: () => {},
    matches: () => false,
    querySelector: (selector) => selector === "[data-stream-player]" ? player : null,
    appendChild(value) { player = value; },
    closest: () => card,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const targetDocument = {
    visibilityState: "visible",
    querySelector: () => null,
    querySelectorAll: () => [node],
    createElement: () => createVideo(),
    addEventListener(type, handler) { documentListeners.set(type, handler); },
    head: { appendChild: () => {} }
  };
  const targetWindow = {
    WingaModules: { marketplace: {} },
    Hls: FakeHls,
    IntersectionObserver: FakeIntersectionObserver,
    navigator: { onLine: true, connection: { saveData: false, effectiveType: "4g", downlink: 10, rtt: 40, addEventListener() {} } },
    innerHeight: 800,
    WINGA_BUILD_VERSION: "test",
    addEventListener: () => {},
    setTimeout,
    clearTimeout
  };
  vm.runInContext(source, vm.createContext({ window: targetWindow }));
  const controller = targetWindow.WingaModules.marketplace.createVideoPlaybackController({
    requestPlaybackToken: async () => ({ customerCode: "example", token: "signed-playback-token", expiresInSeconds: 300 }),
    reportMetric: (event, detail) => metrics.push({ event, detail }),
    now: () => clock,
    windowObject: targetWindow,
    documentObject: targetDocument
  });

  controller.bind(targetDocument);
  const commerceClick = documentListeners.get("click");
  assert.equal(typeof commerceClick, "function");
  const createCommerceTarget = (selector = "", options = {}) => ({
    classList: { contains: (name) => name === "is-active" && options.active === true },
    getAttribute: (name) => name === "aria-pressed" && options.active === true ? "true" : "false",
    closest(query) {
      if (query === "[data-open-product], [data-product-card]") return card;
      if (!selector) return null;
      return query.split(",").map((entry) => entry.trim()).includes(selector) ? this : null;
    }
  });
  commerceClick({ target: createCommerceTarget("[data-buy-product]") });
  assert.equal(metrics.some((entry) => entry.event === "video_buy_click"), false);

  const playbackObserver = observers.find((entry) => Array.isArray(entry.options.threshold) && entry.options.threshold.includes(0.55));
  const visibleEntry = {
    target: node,
    isIntersecting: true,
    intersectionRatio: 0.9,
    boundingClientRect: { top: 100, height: 500 },
    rootBounds: { top: 0, height: 800 }
  };
  playbackObserver.callback([visibleEntry]);
  playbackObserver.callback([visibleEntry]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.ok(player);
  assert.equal(metrics.filter((entry) => entry.event === "video_impression").length, 1);
  assert.equal(metrics.filter((entry) => entry.event === "video_playback_started").length, 1);
  const playbackStartedMetric = metrics.find((entry) => entry.event === "video_playback_started");
  assert.equal(playbackStartedMetric.detail.tokenCached, false);
  assert.equal(playbackStartedMetric.detail.prewarmed, false);
  assert.equal(playbackStartedMetric.detail.bigPipePrefetched, false);
  assert.equal(playbackStartedMetric.detail.contentType, "reel");
  assert.equal(metrics.find((entry) => entry.event === "video_impression").detail.productId, "product-video-observed");

  commerceClick({ target: createCommerceTarget("[data-buy-product]") });
  commerceClick({ target: createCommerceTarget("[data-chat-product]") });
  commerceClick({ target: createCommerceTarget("[data-like-product]") });
  commerceClick({ target: createCommerceTarget("[data-like-product]", { active: true }) });
  commerceClick({ target: createCommerceTarget("[data-share-seller-shop]") });
  commerceClick({ target: createCommerceTarget() });
  const commerceEvents = metrics.filter((entry) => [
    "video_buy_click", "video_message_seller", "video_save", "video_share", "video_product_click"
  ].includes(entry.event));
  assert.deepEqual(commerceEvents.map((entry) => entry.event), [
    "video_buy_click", "video_message_seller", "video_save", "video_share", "video_product_click"
  ]);
  assert.equal(commerceEvents.every((entry) => entry.detail.productId === "product-video-observed"), true);

  clock = 2000;
  player.dispatch("waiting");
  clock = 2500;
  player.dispatch("playing");
  player.currentTime = 9.6;
  player.dispatch("timeupdate");
  player.dispatch("timeupdate");
  player.currentTime = 0.2;
  player.dispatch("timeupdate");
  player.muted = false;
  player.dispatch("volumechange");
  player.muted = true;
  player.dispatch("volumechange");

  clock = 3500;
  player.pause();
  clock = 4000;
  await player.play();
  clock = 5000;
  controller.releaseNode(node);

  assert.equal(metrics.filter((entry) => entry.event === "video_complete").length, 1);
  assert.equal(metrics.filter((entry) => entry.event === "video_replay").length, 1);
  assert.equal(metrics.filter((entry) => entry.event === "video_unmute").length, 1);
  assert.equal(metrics.filter((entry) => entry.event === "video_mute").length, 1);
  assert.equal(metrics.filter((entry) => entry.event === "video_playback_paused").length, 1);
  assert.equal(metrics.filter((entry) => entry.event === "video_resume").length, 1);
  const summaries = metrics.filter((entry) => entry.event === "video_playback_summary");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].detail.watchedMs, 3000);
  assert.equal(summaries[0].detail.bufferedMs, 500);
  assert.equal(summaries[0].detail.bufferRatio, 0.143);
  assert.equal(metrics.every((entry) => !("providerId" in entry.detail)), true);
  const sessionId = playbackStartedMetric.detail.playbackSessionId;
  assert.match(sessionId, /^[a-zA-Z0-9_-]{16,80}$/);
  assert.equal(metrics.every(entry => entry.detail.playbackSessionId === sessionId), true);
  assert.equal(new Set(metrics.map(entry => entry.detail.fingerprint)).size, metrics.length);
  await controller.activateNode(node, { userInitiated: true });
  const nextStart = metrics.filter(entry => entry.event === "video_playback_started").at(-1);
  assert.notEqual(nextStart.detail.playbackSessionId, sessionId);
  controller.releaseNode(node);
});

test("backend intelligence maps video lifecycle sources into bounded canonical signals", async () => {
  const root = path.resolve(__dirname, "..");
  const { createIntelligencePlatform, PRODUCT_SIGNAL_WEIGHTS, SELLER_SIGNAL_WEIGHTS } = require(path.join(root, "backend", "intelligence-platform.js"));
  const persisted = [];
  const platform = createIntelligencePlatform({
    appendEvent: async () => {},
    persistEvent: async (event, scores) => persisted.push({ event, scores }),
    now: () => new Date("2026-09-01T09:00:00.000Z"),
    logger: { warn() {} }
  });
  const context = {
    session: { username: "buyer_video" },
    req: { headers: { "user-agent": "Mozilla/5.0 (Linux; Android 14)", "cf-ipcountry": "TZ" } },
    store: { products: [{ id: "product-video-1", uploadedBy: "seller_video" }] }
  };

  const playEvent = await platform.ingestClientEvent({
    level: "info",
    event: "video_playback_started",
    fingerprint: "video:video_playback_started",
    context: { productId: "product-video-1", surface: "home-feed", watchedMs: 1200,
      playbackSessionId: "session-video-0001", measurementVersion: "video-session-v2" }
  }, context);
  const pauseEvent = await platform.ingestClientEvent({
    level: "info",
    event: "video_playback_paused",
    fingerprint: "video:video_playback_paused",
    context: { productId: "product-video-1", surface: "home-feed", watchedMs: 2200 }
  }, context);
  const completionEvent = await platform.ingestClientEvent({
    level: "info",
    event: "video_complete",
    fingerprint: "video:video_complete",
    context: { productId: "product-video-1", surface: "home-feed", watchedMs: 8000 }
  }, context);
  const buyEvent = await platform.ingestClientEvent({
    level: "info",
    event: "video_buy_click",
    fingerprint: "video:video_buy_click",
    context: { productId: "product-video-1", surface: "product_card" }
  }, context);
  const purchaseConversionEvent = await platform.ingestClientEvent({
    level: "info",
    event: "video_purchase_conversion",
    fingerprint: "video:video_purchase_conversion",
    context: { productId: "product-video-1", surface: "checkout" }
  }, context);

  assert.equal(playEvent.eventType, "video_play");
  assert.equal(playEvent.metadata.playbacksessionid, "session-video-0001");
  assert.equal(playEvent.metadata.measurementversion, "video-session-v2");
  assert.equal(playEvent.sessionId, "session-video-0001");
  assert.equal(pauseEvent.eventType, "video_pause");
  assert.equal(completionEvent.eventType, "video_complete");
  assert.equal(buyEvent.eventType, "video_buy_click");
  assert.equal(purchaseConversionEvent.eventType, "video_purchase_conversion");
  assert.equal(purchaseConversionEvent.quality.known, true);
  assert.equal(playEvent.quality.known, true);
  assert.equal(playEvent.quality.scoreableProduct, true);
  assert.equal(pauseEvent.quality.known, true);
  assert.equal(PRODUCT_SIGNAL_WEIGHTS.video_complete, 2);
  assert.equal(PRODUCT_SIGNAL_WEIGHTS.video_buy_click, 1.5);
  assert.equal(PRODUCT_SIGNAL_WEIGHTS.video_save, 1);
  assert.equal(PRODUCT_SIGNAL_WEIGHTS.video_purchase_conversion, 0);
  assert.equal(SELLER_SIGNAL_WEIGHTS.video_purchase_conversion, 0);
  assert.equal(platform.getProductScore("product-video-1").score, 4.25);
  await platform.drainForTests();
  assert.equal(persisted.length, 5);
  assert.equal(persisted.every((entry) => entry.event.productId === "product-video-1"), true);
});
test("verified payments schedule fail-open video conversion attribution after commerce responses", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const helperStart = source.indexOf("function scheduleVideoPurchaseConversionAttribution");
  const helperEnd = source.indexOf("const demandService = createDemandService();", helperStart);
  const orderStart = source.indexOf('event: "order_created"');
  const orderEnd = source.indexOf('url.pathname === "/api/media/videos/direct-upload"', orderStart);
  const webhookStart = source.indexOf('url.pathname === "/api/payments/webhook"');
  const webhookEnd = source.indexOf('if (req.method === "PATCH" && /^\\/api\\/products', webhookStart);
  const transitionStart = source.indexOf('/^\\/api\\/orders\\/[^/]+\\/status$/.test(url.pathname)');
  const transitionEnd = source.indexOf('url.pathname === "/api/products"', transitionStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  assert.ok(orderStart >= 0 && orderEnd > orderStart);
  assert.ok(webhookStart >= 0 && webhookEnd > webhookStart);
  assert.ok(transitionStart >= 0 && transitionEnd > transitionStart);
  const helperSource = source.slice(helperStart, helperEnd);
  const orderSource = source.slice(orderStart, orderEnd);
  const webhookSource = source.slice(webhookStart, webhookEnd);
  const transitionSource = source.slice(transitionStart, transitionEnd);
  assert.match(helperSource, /hasRecentVideoCommerceAttribution/);
  assert.match(helperSource, /setImmediate/);
  assert.match(helperSource, /video_purchase_conversion/);
  assert.match(helperSource, /server_verified_recent_video_v1/);
  assert.match(helperSource, /failed open/);
  assert.doesNotMatch(orderSource, /scheduleVideoPurchaseConversionAttribution/);
  assert.match(webhookSource, /paymentStatus === "paid" && !duplicatePaymentEvent/);
  assert.ok(webhookSource.indexOf("sendJson(res, 202") < webhookSource.indexOf("scheduleVideoPurchaseConversionAttribution"));
  assert.match(transitionSource, /nextStatus === "paid"/);
  assert.ok(transitionSource.lastIndexOf("sendJson(res, 200") < transitionSource.indexOf("scheduleVideoPurchaseConversionAttribution"));
});
test("seller analytics renders aggregate video intelligence without viewer identity", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "admin", "ui.js"), "utf8");
  const context = {
    window: {
      WingaModules: {
        admin: {}
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context);

  function createNode(tag, properties = {}) {
    return {
      tag,
      ...properties,
      children: [],
      append(...children) {
        this.children.push(...children);
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      replaceChildren(...children) {
        this.children = children;
      }
    };
  }

  const panel = createNode("section");
  const module = context.window.WingaModules.admin.createAdminUiModule({
    createElement: createNode,
    createSectionHeading: (properties) => createNode("heading", properties),
    createEmptyState: (textContent) => createNode("empty", { textContent }),
    getAnalyticsPanel: () => panel,
    formatNumber: (value) => String(value),
    getCategoryLabel: (value) => String(value),
    getStatusLabel: (value) => String(value),
    isAdminUser: () => false,
    translate: (key) => key
  });

  module.renderAnalyticsPanel({
    totalProducts: 1,
    approvedProducts: 1,
    pendingProducts: 0,
    rejectedProducts: 0,
    totalViews: 10,
    totalLikes: 2,
    demand: {},
    market: {},
    searchDemand: {},
    topCategories: [],
    recentProducts: [],
    video: {
      privacy: "seller-scoped-aggregate-only",
      totalVideoProducts: 1,
      plays: 42,
      completionRate: 0.75,
      videoAssistedActions: 6,
      topVideos: [{
        productId: "video-product-1",
        productName: "Runway dress",
        plays: 42,
        completionRate: 0.75,
        videoAssistedActions: 6,
        buyerId: "buyer-secret"
      }]
    }
  }, "Performance", "Catalog");

  const grid = panel.children.find((node) => node.className === "analytics-grid");
  const labels = grid.children.map((card) => card.children[0]?.textContent);
  assert.equal(labels.includes("analytics.videoProducts"), true);
  assert.equal(labels.includes("analytics.videoPlays"), true);
  assert.equal(labels.includes("analytics.videoCompletionRate"), true);
  assert.equal(labels.includes("analytics.videoAssistedActions"), true);

  const list = panel.children.find((node) => node.className === "analytics-list");
  const topVideoItem = list.children.find((item) => item.children[0]?.textContent === "analytics.topVideoPerformance");
  assert.ok(topVideoItem);
  assert.match(topVideoItem.children[1].textContent, /Runway dress - 42 analytics\.videoPlaysShort/);
  assert.match(topVideoItem.children[1].textContent, /75% analytics\.videoCompleteShort/);
  assert.equal(JSON.stringify(panel).includes("buyer-secret"), false);
});
test("payment refund adapter preserves signed durable provider orchestration", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "cloudflare", "payment-refund-adapter.js"), "utf8");
  const config = fs.readFileSync(path.join(root, "wrangler.payment-refund.jsonc"), "utf8");
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

  assert.match(source, /class RefundCoordinator extends DurableObject/);
  assert.match(source, /env\.REFUND_COORDINATOR\.idFromName\(payload\.idempotencyKey\)/);
  assert.match(source, /X-Winga-Refund-Signature/);
  assert.match(source, /flutterwave-signature/);
  assert.match(source, /verifyHmacHex/);
  assert.match(source, /verifyHmacBase64/);
  assert.match(source, /timingSafeEqual/);
  assert.match(source, /MAX_BODY_BYTES = 32 \* 1024/);
  assert.match(source, /setAlarm\(Date\.now\(\) \+ POLL_INTERVAL_MS\)/);
  assert.match(source, /status: uncertain \? "submission_unknown" : "retryable"/);
  assert.match(source, /base \+ "\/transactions\/"/);
  assert.match(source, /base \+ "\/refunds\/"/);
  assert.match(config, /"name": "winga-payment-refund-adapter"/);
  assert.match(config, /"name": "REFUND_COORDINATOR"/);
  assert.match(config, /"new_sqlite_classes": \["RefundCoordinator"\]/);
  assert.equal(packageJson.scripts["deploy:worker:payment-refund"], "npx wrangler deploy --config wrangler.payment-refund.jsonc");
});
test("feed modules enforce contract, dedupe, sponsorship, frequency caps, and fail open", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "marketplace", "feed-modules.js"), "utf8");
  const buildSource = fs.readFileSync(path.join(root, "scripts", "build-vercel-static.js"), "utf8");
  const events = [];
  const context = vm.createContext({
    window: { WingaModules: { marketplace: {} } },
    Date,
    Map,
    Set
  });
  vm.runInContext(source, context);
  const createProduct = (id, uploadedBy, overrides = {}) => ({
    id,
    uploadedBy,
    name: id,
    image: `/uploads/${id}.webp`,
    images: [`/uploads/${id}.webp`],
    category: "fashion",
    status: "approved",
    availability: "available",
    createdAt: `2026-09-${String(12 - (Number(id.replace(/\D/g, "")) || 0)).padStart(2, "0")}T10:00:00.000Z`,
    views: 10,
    likes: 2,
    ...overrides
  });
  const products = Array.from({ length: 20 }, (_, index) => createProduct(`p${index + 1}`, `seller-${(index % 8) + 1}`));
  products[8].uploadedBy = "followed-person";
  products[9].uploadedBy = "followed-person";
  [10, 11].forEach((index) => {
    products[index].category = "reels";
    products[index].mediaItems = [{ type: "video", status: "ready", moderationStatus: "approved", provider: "cloudflare-stream", providerId: `stream_video_${index}` }];
  });
  const composer = context.window.WingaModules.marketplace.createFeedModuleComposer({
    config: { maxModules: 4 },
    reportEvent: (name, payload) => events.push({ name, payload })
  });
  const modules = composer.compose({
    products,
    verticalProductIds: products.slice(0, 8).map((product) => product.id),
    followedUsernames: ["followed-person"],
    promotions: [{ productId: "p20", status: "active", paymentStatus: "paid" }],
    currentUser: "viewer"
  });
  const contractKeys = ["id", "type", "title", "reason", "source", "items", "maxItems", "frequencyCap", "dedupeKey", "priority", "placementRule", "sponsored", "analyticsMetadata"];
  assert.equal(modules.length >= 3, true);
  assert.equal(contractKeys.every((key) => Object.prototype.hasOwnProperty.call(modules[0], key)), true);
  assert.equal(modules.some((module) => module.type === "new-from-following"), true);
  assert.equal(modules.some((module) => module.type === "trending-reels"), true);
  const sponsored = modules.find((module) => module.type === "sponsored-shops");
  assert.equal(Boolean(sponsored?.sponsored), true);
  assert.equal(sponsored?.title, "Sponsored");
  const moduleIds = modules.flatMap((module) => module.items.map((product) => product.id));
  assert.equal(moduleIds.some((id) => products.slice(0, 8).some((product) => product.id === id)), false);
  assert.equal(new Set(moduleIds).size, moduleIds.length);
  assert.equal(modules.every((module, index) => module.placementRule.afterItems === 8 + (index * 10)), true);
  composer.markRendered(modules[0]);
  const secondComposition = composer.compose({ products, followedUsernames: ["followed-person"] });
  assert.equal(secondComposition.some((module) => module.dedupeKey === modules[0].dedupeKey), false);
  const sameSellerComposer = context.window.WingaModules.marketplace.createFeedModuleComposer();
  const sameSellerModules = sameSellerComposer.compose({
    products: [
      createProduct("p101", "candidate-seller"),
      createProduct("p102", "candidate-seller"),
      createProduct("p103", "viewer")
    ],
    verticalProductIds: ["p101"],
    currentUser: { username: "viewer" }
  });
  const sameSellerShopModule = sameSellerModules.find((module) => module.type === "shops-you-may-like");
  assert.deepEqual(Array.from(sameSellerShopModule.items, (product) => product.id), ["p102"]);
  const broken = {};
  Object.defineProperty(broken, "id", { get() { throw new Error("bad candidate"); } });
  assert.deepEqual(Array.from(composer.compose({ products: [broken] })), []);
  assert.equal(events.some((entry) => entry.name === "module_failure"), true);
  assert.match(source, /window\.WingaModules\.marketplace\.createFeedModuleComposer = createFeedModuleComposer;/);
  assert.match(buildSource, /"src\/marketplace\/feed-modules\.js"/);
  const uiSource = fs.readFileSync(path.join(root, "src", "marketplace", "ui.js"), "utf8");
  assert.match(uiSource, /feedModuleProductIds\.has\(product\?\.id\)/);
  assert.match(uiSource, /module_impression/);
  assert.match(uiSource, /const protectedVerticalProductIds = safeList\s+\.filter\(\(product\) => product\?\.id && product\.id !== reservedModuleCandidateId\)\s+\.map\(\(product\) => product\.id\);/);
  assert.match(uiSource, /function getShowcaseMediaCandidates\(product\)/);
  assert.match(uiSource, /data-showcase-candidate-managed/);
  assert.match(uiSource, /if \(section && !section\.querySelector\("\.showcase-card"\)\) \{\s+section\.remove\(\);/);
  assert.match(uiSource, /if \(Date\.now\(\) - startedAt >= maxWaitMs\) \{\s+section\.remove\(\);/);
  assert.doesNotMatch(uiSource, /intelligentFeedEnabled && !shouldUseMobileEndlessHomeFeed/);
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  assert.match(appSource, /const renderDescriptorAsStream = descriptor\.kind === "stream"\s+\|\| shouldPreferHomeContinuousMarketplaceStream\(\);/);
  assert.match(appSource, /if \(renderDescriptorAsStream\) \{\s+insertedNodes = createContinuousDiscoveryStreamElements/);
  assert.match(appSource, /function enforceSingleMobileHomeHorizontalRow\(scope = productsContainer\)/);
  assert.match(appSource, /validRows\.slice\(1\)\.forEach\(\(row\) => row\.remove\(\)\)/);
});

test("social API client preserves cursor paging and person follow mutation semantics", async () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "api", "social-client.js"), "utf8");
  const requests = [];
  const context = vm.createContext({
    window: { WingaModules: { api: {} } },
    URLSearchParams,
    encodeURIComponent,
    Set,
    JSON
  });
  vm.runInContext(source, context);
  const client = context.window.WingaModules.api.social.createSocialApiClient({
    baseUrl: "/api/",
    createAuthHeaders: () => ({ "X-CSRF-Token": "csrf" }),
    fetchJson: async (url, options = {}) => {
      requests.push({ url, options });
      return { ok: true };
    }
  });
  await client.loadFollows({ direction: "followers", limit: 500, cursor: "2026-09-12T10:00:00.000Z|person-b" });
  await client.loadFollowSuggestions({ limit: 500 });
  await client.loadSocialProfile("person/b", { source: "follow" });
  await client.setFollow("person/b", true, { source: "suggested_follow" });
  await client.setFollow("person/b", false);
  await client.importLegacyFollows(["person-a", "person-a", "person-b"]);
  await client.setBlock("person-c", true);
  await client.setContentVisibility("reel", "reel/one", "followers");
  await client.loadUserCollections("person/b", { limit: 99, cursor: "2026-09-15T10:00:00.000Z|collection-one" });
  await client.createCollection({ title: "Wedding looks", visibility: "followers" });
  await client.updateCollection("collection/one", { expectedRowVersion: 1, status: "published" });
  await client.setCollectionItem("collection/one", "product/one", { position: 2, note: "Best value" });
  await client.setCollectionItem("collection/one", "product/one", { remove: true });
  await client.loadBlocks({ limit: 500, cursor: "2026-09-15T12:00:00.000Z|person-c" });
  assert.match(requests[0].url, /direction=followers/);
  assert.match(requests[0].url, /limit=100/);
  assert.match(requests[0].url, /cursor=/);
  assert.match(requests[1].url, /social\/suggestions\?limit=30/);
  assert.match(requests[2].url, /person%2Fb\?source=follow$/);
  assert.equal(requests[3].options.method, "PUT");
  assert.equal(JSON.parse(requests[3].options.body).source, "suggested_follow");
  assert.equal(requests[4].options.method, "DELETE");
  assert.equal(JSON.parse(requests[5].options.body).usernames.length, 2);
  assert.equal(requests[6].options.method, "PUT");
  assert.equal(requests[7].options.method, "PATCH");
  assert.match(requests[7].url, /social\/content\/reel\/reel%2Fone\/visibility$/);
  assert.deepEqual(JSON.parse(requests[7].options.body), { visibility: "followers" });
  assert.match(requests[8].url, /person%2Fb\/collections\?limit=30&cursor=/);
  assert.equal(requests[9].options.method, "POST");
  assert.equal(JSON.parse(requests[9].options.body).visibility, "followers");
  assert.equal(requests[10].options.method, "PATCH");
  assert.match(requests[10].url, /collections\/collection%2Fone$/);
  assert.equal(requests[11].options.method, "PUT");
  assert.deepEqual(JSON.parse(requests[11].options.body), { position: 2, note: "Best value" });
  assert.equal(requests[12].options.method, "DELETE");
  assert.match(requests[13].url, /social\/blocks\?limit=100&cursor=/);
  assert.equal(requests.slice(1).every((request) => request.options.headers["X-CSRF-Token"] === "csrf"), true);
  assert.match(requests[3].url, /person%2Fb$/);
  await assert.rejects(client.setContentVisibility("message", "message-1", "private"), /Invalid public content type/);
  await assert.rejects(client.setContentVisibility("product", "product-1", "friends"), /Invalid content visibility/);
});

test("public content visibility is owner-scoped and protects direct video playback", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  assert.match(serverSource, /const socialVisibilityMatch = url\.pathname\.match/);
  assert.match(serverSource, /product\|reel\|review/);
  assert.match(serverSource, /setPublicContentVisibility\(\s*user\.username/);
  assert.match(serverSource, /await deleteCachePrefix\("products:v1:"\)/);
  assert.match(serverSource, /contentVisibility === "followers" && Boolean\(intent\?\.viewerFollowsOwner\)/);
  assert.match(serverSource, /const visibilityAllowed = !intent\?\.viewerBlocked/);
  assert.match(serverSource, /readPlayableVideo\?\.\(videoPlaybackMatch\[1\], \{\s*viewerUsername:/);
  assert.match(dataSource, /async setPublicContentVisibility\(contentType, contentId, visibility\) \{\s*assertPersonAccess\(\)/);
  assert.match(dataSource, /state\.productQueryCache\.clear\(\)/);
});

test("public collections are canonical privacy-aware curator content", () => {
  const root = path.resolve(__dirname, "..");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const dbSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");
  const migrationSource = fs.readFileSync(path.join(root, "backend", "migrations", "index.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  assert.match(migrationSource, /2026091503_public_collections/);
  assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS public_collection_items/);
  assert.match(dbSource, /async function createUserCollection/);
  assert.match(dbSource, /async function updateUserCollection/);
  assert.match(dbSource, /async function readUserCollectionsPage/);
  assert.match(dbSource, /capabilities\.push\("curator"\)/);
  assert.match(dbSource, /public_curator_activity/);
  assert.match(serverSource, /collection_created/);
  assert.match(serverSource, /collection_published/);
  assert.match(serverSource, /collection_item_added/);
  assert.match(serverSource, /emitLiveEvent\(notification\.userId, "notification"/);
  assert.match(dataSource, /async createUserCollection\(payload = \{\}\)/);
  assert.match(dataSource, /async setUserCollectionItem\(collectionId, productId, options = \{\}\)/);
});

test("profile collections support create add publish and localized responsive rendering", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "profile", "ui.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");

  assert.match(appSource, /function loadProfileCollections\(options = \{\}\)/);
  assert.match(appSource, /WingaDataLayer\.loadUserCollections\(username, \{ limit: 30 \}\)/);
  assert.match(appSource, /WingaDataLayer\.createUserCollection/);
  assert.match(appSource, /WingaDataLayer\.setUserCollectionItem/);
  assert.match(appSource, /function removeProfileCollectionItem/);
  assert.match(appSource, /WingaDataLayer\.updateUserCollection/);
  assert.match(appSource, /data-profile-collection-form/);
  assert.match(appSource, /data-publish-profile-collection/);
  assert.match(controllerSource, /collectionsMarkup: deps\.renderProfileCollectionsSection/);
  assert.match(controllerSource, /socialProfile\?\.publicContent\?\.collections/);
  assert.match(uiSource, /collectionsMarkup/);
  assert.match(styleSource, /\.profile-collection-previews/);
  assert.match(styleSource, /@media \(max-width:560px\)/);
});

test("public person profiles consume privacy-filtered collections without exposing private behavior", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");

  assert.match(appSource, /function openPersonProfile\(username, options = \{\}\)/);
  assert.match(appSource, /WingaDataLayer\.loadSocialProfile\(safeUsername/);
  assert.match(appSource, /WingaDataLayer\.loadUserCollections\(safeUsername, \{ limit: 12 \}\)/);
  assert.match(appSource, /data-public-collection-product/);
  assert.match(appSource, /loadSocialProfile\(safeUsername, \{ source: personProfileState\.source \}\)/);
  assert.equal(appSource.includes('profileUsername: safeUsername'), false);
  assert.match(appSource, /data-block-person-profile/);
  assert.match(appSource, /function blockPersonFromProfile\(button\)/);
  assert.match(appSource, /WingaDataLayer\.setUserBlock\(username, true\)/);
  assert.match(appSource, /followedIds\.delete\(username\)/);
  assert.match(appSource, /chatUiState\.activeContext\?\.withUser === username/);
  assert.match(appSource, /Promise\.all\(\[refreshUsersState\(\), refreshMessagesState\(\), refreshNotificationsState\(\)\]\)/);
  assert.match(appSource, /await refreshHomeFeedFromTab\(\)/);
  assert.match(appSource, /data-open-person-profile=/);
  assert.doesNotMatch(appSource, /personProfileState\.(purchases|messages|savedItems|browsingHistory)/);
  assert.match(styleSource, /#person-profile-modal/);
  assert.match(styleSource, /body\.person-profile-open/);
  assert.match(styleSource, /\.person-profile-products/);
  assert.match(styleSource, /\.person-profile-actions/);
  assert.match(styleSource, /\.person-profile-block/);
});

test("Profile manages the signed-in person's blocked list without exposing private activity", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "profile", "ui.js"), "utf8");
  const migrationSource = fs.readFileSync(path.join(root, "backend", "migrations", "index.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");

  assert.match(serverSource, /req\.method === "GET" && url\.pathname === "\/api\/social\/blocks"/);
  assert.match(serverSource, /readUserBlockedPage\(user\.username/);
  assert.match(serverSource, /"Cache-Control": "private, no-store"/);
  assert.match(dataSource, /async loadBlockedUsers\(options = \{\}\)/);
  assert.match(appSource, /function loadProfileBlockedPeople\(options = \{\}\)/);
  assert.match(appSource, /WingaDataLayer\.loadBlockedUsers\(\{/);
  assert.match(appSource, /function unblockPersonFromProfile\(username, button\)/);
  assert.match(appSource, /setUserBlock\(safeUsername, false\)/);
  assert.match(appSource, /data-load-more-blocked-people/);
  assert.match(controllerSource, /blockedPeopleMarkup: deps\.renderProfileBlockedPeopleSection/);
  assert.match(uiSource, /blockedPeopleMarkup/);
  assert.match(migrationSource, /2026091504_user_blocks_cursor/);
  assert.match(migrationSource, /notification-authorization/);
  assert.match(migrationSource, /social-notification-frequency/);
  assert.match(appSource, /Promise\.all\(\[refreshUsersState\(\), refreshMessagesState\(\), refreshNotificationsState\(\)\]\)/);
  assert.match(styleSource, /\.profile-blocked-people-section/);
  assert.match(serverSource, /readUserBlockRelationships\(viewer\.username\)/);
  assert.match(serverSource, /buildMessagesSummary\(store, user\.username, blockedUsernames\)/);
  assert.match(serverSource, /hasUserBlockBetween\(sender\.username, receiver\.username\)/);
  assert.match(serverSource, /code: "conversation_blocked"/);
  assert.doesNotMatch(appSource, /profileBlockedPeopleState\.(purchases|messages|savedItems|browsingHistory)/);
});

test("public person profile reports a generic user through the canonical trust workflow", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");

  assert.ok(appSource.includes('data-report-person="${escapeHtml(profile.username || "")}"'));
  const handlerStart = appSource.indexOf('const personButton = event.target.closest("[data-report-person]")');
  assert.notEqual(handlerStart, -1);
  const handlerSource = appSource.slice(handlerStart, handlerStart + 900);
  assert.ok(handlerSource.includes("closePersonProfileModal({ restoreFocus: false })"));
  assert.ok(handlerSource.includes('targetType: "user"'));
  assert.ok(handlerSource.includes("targetUserId: username"));
  assert.ok(handlerSource.includes('translateUi("trust.reportPerson"'));
  assert.ok(appSource.includes('targetUserId: trustReportState.targetType === "user" ? trustReportState.targetUserId : ""'));
  assert.equal(handlerSource.includes("data-report-product-context"), false);
});

test("Profile follower and following counts open one canonical cursor-paged connections manager", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "profile", "ui.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");
  const dbSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");

  assert.match(controllerSource, /action: "followers"/);
  assert.match(controllerSource, /action: "following"/);
  assert.match(controllerSource, /deps\.openProfileConnections\?\.\(action\)/);
  assert.match(controllerSource, /socialConnectionsMarkup: deps\.renderProfileConnectionsSection/);
  assert.match(uiSource, /socialConnectionsMarkup/);
  assert.match(appSource, /function loadProfileConnections\(direction = profileConnectionsState\.direction/);
  assert.match(appSource, /WingaDataLayer\.loadFollows\(\{/);
  assert.match(appSource, /limit: 30/);
  assert.match(appSource, /data-profile-connections-tab="followers"/);
  assert.match(appSource, /data-profile-connections-tab="following"/);
  assert.match(appSource, /data-open-person-profile=.*data-person-profile-source="follow"/);
  assert.match(appSource, /data-follow-source="profile_connections"/);
  assert.match(appSource, /loadProfileConnections\(profileConnectionsState\.direction, \{ force: true \}\)/);
  assert.match(dbSource, /viewer_edge\.follower_username = \$2/);
  assert.match(styleSource, /\.profile-connections-tabs/);
  assert.match(styleSource, /\.profile-connection-person/);
  assert.doesNotMatch(appSource, /profileConnectionsState\.(purchases|messages|savedItems|browsingHistory)/);
});

test("profile people suggestions use canonical public social graph with attributed follows", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "profile", "controller.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "profile", "ui.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");

  assert.match(appSource, /function loadProfileFollowSuggestions\(options = \{\}\)/);
  assert.match(appSource, /WingaDataLayer\.loadFollowSuggestions\(\{ limit: 8 \}\)/);
  assert.match(appSource, /data-follow-person=.*data-follow-source="suggested_follow"/);
  assert.match(appSource, /function isPersonFollowed\(username\)/);
  assert.match(appSource, /function toggleFollowPerson\(username, options = \{\}\)/);
  assert.match(appSource, /setUserFollow\(username, following, options\)/);
  assert.match(appSource, /data-person-profile-source="follow"/);
  assert.match(appSource, /function refreshProfileFollowSuggestionsSurface\(\)/);
  assert.match(appSource, /currentPanel\.replaceWith\(nextPanel\)/);
  assert.match(controllerSource, /followSuggestionsMarkup: deps\.renderProfileFollowSuggestionsSection/);
  assert.match(uiSource, /followSuggestionsMarkup/);
  assert.match(styleSource, /\.profile-follow-suggestion-list/);
  assert.doesNotMatch(appSource, /profileFollowSuggestionState\.(purchases|messages|savedItems|browsingHistory)/);
});
test("visual categories reuse canonical taxonomy with fail-soft localized discovery", () => {
  const root = path.resolve(__dirname, "..");
  const source = fs.readFileSync(path.join(root, "src", "categories", "ui.js"), "utf8");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const styleSource = fs.readFileSync(path.join(root, "style.css"), "utf8");
  const categoryConfigSource = fs.readFileSync(path.join(root, "src", "config", "categories.js"), "utf8");

  assert.match(source, /visual-categories-v2/);
  assert.match(source, /deps\.getAvailableTopCategories\(\)/);
  assert.match(source, /category\.visualPriority/);
  assert.match(source, /category\.featured === true/);
  assert.match(source, /deps\.getCategoryPreviewProduct\(category\.value\)/);
  assert.match(source, /data-more-categories-toggle/);
  assert.match(source, /category_card_impression/);
  assert.match(source, /category_hero_click/);
  assert.match(source, /fallbackSrc: visual\.fallback/);
  assert.match(source, /data-visual-categories-back/);
  assert.match(source, /"data-image-action-product": visual\.productId/);
  assert.match(appSource, /surface === "visual_categories" \|\| surface === "category_hero"/);
  assert.match(appSource, /getBrokenMarketplaceImageSet\(productId\)\.has\(sanitizeImageSource\(imageSource, ""\)\)/);
  assert.doesNotMatch(source, /data-visual-sprite/);
  assert.doesNotMatch(styleSource, /visual-categories-v2\.webp/);
  assert.match(categoryConfigSource, /VISUAL_CATEGORY_PRESENTATION/);
  assert.doesNotMatch(categoryConfigSource, /visualSprite/);
  assert.equal(fs.existsSync(path.join(root, "src", "assets", "visual-categories-v2.webp")), false);
  assert.match(appSource, /function hydrateVisualCategoryPreviews\(options = \{\}\)/);
  assert.match(appSource, /queryProductsPage\.call\(window\.WingaDataLayer/);
  assert.match(appSource, /function getStableVisualCategoryIndex\(seed, length\)/);
  assert.match(appSource, /getVisualCategoryAudienceKey\(\) \+ "\\|" \+ topValue/);
  assert.match(appSource, /categorySurface: "detail"/);
  assert.match(appSource, /function returnToVisualCategoriesRoot\(\)/);
  assert.match(appSource, /isVisualCategoriesActive:/);
  assert.match(appSource, /activeMobileNav === "categories"/);
  assert.match(appSource, /renderFilterCategories\(\);\s+renderCurrentView\(\{ force: true, reason: "visual_categories_open" \}\)/);
  assert.match(styleSource, /\.visual-category-grid\{[\s\S]*grid-template-columns:repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(styleSource, /@media \(max-width:720px\)\{[\s\S]*\.visual-category-grid\{[\s\S]*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.doesNotMatch(source, /\[\s*["']wanawake["']\s*,\s*["']wanaume["']/);

  for (const locale of ["en", "sw", "fr", "ar"]) {
    const catalog = JSON.parse(fs.readFileSync(path.join(root, "src", "localization", "catalogs", `${locale}.json`), "utf8"));
    [
      "categories.heroTitle",
      "categories.heroSubtitle",
      "categories.shopNow",
      "categories.primaryTitle",
      "categories.moreTitle",
      "categories.seeAll",
      "categories.showLess",
      "categories.exploreCategory",
      "categories.cardAria",
      "categories.imageAlt",
      "categories.subcategoriesTitle"
    ].forEach((key) => assert.equal(typeof catalog.messages[key], "string", `${locale} missing ${key}`));
  }
});
(async () => {
  let passed = 0;
  for (const entry of tests) {
    try {
      await entry.fn();
      passed += 1;
      console.log(`PASS ${entry.name}`);
    } catch (error) {
      console.error(`FAIL ${entry.name}`);
      console.error(error);
      process.exit(1);
    }
  }

  console.log(`Frontend core tests passed: ${passed}/${tests.length}`);
})();

test("video captions load without blocking playback and reduced motion requires user intent", async () => {
  const root = path.resolve(__dirname, "..");
  const playbackSource = fs.readFileSync(path.join(root, "src", "marketplace", "video-playback.js"), "utf8");
  const observers = [];
  const nodeListeners = new Map();
  const nodeAttributes = new Map([
    ["role", "button"],
    ["tabindex", "0"],
    ["aria-label", "Play product video"]
  ]);
  const videoAttributes = new Map();
  const captionTracks = [];
  let player = null;
  let captionRequests = 0;
  let playCalls = 0;

  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      observers.push(this);
    }
    observe() {}
    unobserve() {}
  }

  const videoListeners = new Map();
  const video = {
    dataset: {},
    paused: true,
    readyState: 4,
    muted: true,
    volume: 1,
    setAttribute(name, value) { videoAttributes.set(name, String(value)); },
    removeAttribute: () => {},
    addEventListener(type, handler, options = {}) {
      const handlers = videoListeners.get(type) || [];
      handlers.push({ handler, once: options?.once === true });
      videoListeners.set(type, handlers);
    },
    dispatch(type) {
      const handlers = (videoListeners.get(type) || []).slice();
      handlers.forEach((entry) => entry.handler());
      videoListeners.set(type, handlers.filter((entry) => !entry.once));
    },
    appendChild(track) { captionTracks.push(track); },
    play() {
      playCalls += 1;
      this.paused = false;
      this.dispatch("play");
      this.dispatch("playing");
      return Promise.resolve();
    },
    pause() {
      if (this.paused) return;
      this.paused = true;
      this.dispatch("pause");
    },
    load: () => {},
    remove() { player = null; }
  };

  class FakeHls {
    static Events = { ERROR: "error", MANIFEST_PARSED: "manifest" };
    static isSupported() { return true; }
    constructor() { this.handlers = new Map(); this.levels = []; }
    on(type, handler) { this.handlers.set(type, handler); }
    loadSource() {}
    attachMedia(media) {
      queueMicrotask(() => {
        media.dispatch("loadeddata");
        this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.();
      });
    }
    destroy() {}
  }

  const card = {};
  const node = {
    dataset: { videoProviderId: "stream-caption-ready", videoTitle: "Nguo mpya" },
    isConnected: true,
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    setAttribute(name, value) { nodeAttributes.set(name, String(value)); },
    getAttribute(name) { return nodeAttributes.get(name) || null; },
    removeAttribute(name) { nodeAttributes.delete(name); },
    matches: () => false,
    querySelector: (selector) => selector === "[data-stream-player]" ? player : null,
    appendChild(value) { player = value; },
    closest: () => card,
    addEventListener(type, handler) { nodeListeners.set(type, handler); },
    removeEventListener(type) { nodeListeners.delete(type); }
  };
  const reducedMotionQuery = {
    matches: true,
    addEventListener: () => {}
  };
  const targetDocument = {
    visibilityState: "visible",
    documentElement: { lang: "sw" },
    querySelector: () => null,
    querySelectorAll: () => [node],
    createElement(tagName) {
      if (tagName === "video") return video;
      assert.equal(tagName, "track");
      return { dataset: {}, addEventListener: () => {}, track: { mode: "disabled" } };
    },
    addEventListener: () => {},
    head: { appendChild: () => {} }
  };
  const targetWindow = {
    WingaModules: { marketplace: {} },
    Hls: FakeHls,
    IntersectionObserver: FakeIntersectionObserver,
    navigator: { onLine: true, language: "en", connection: { saveData: false } },
    matchMedia: () => reducedMotionQuery,
    innerHeight: 800,
    addEventListener: () => {},
    setTimeout,
    clearTimeout
  };
  const context = vm.createContext({ window: targetWindow });
  vm.runInContext(playbackSource, context);
  const controller = targetWindow.WingaModules.marketplace.createVideoPlaybackController({
    requestPlaybackToken: async () => ({ customerCode: "example", token: "caption-token", expiresInSeconds: 300 }),
    requestCaptions: async () => {
      captionRequests += 1;
      return { items: [{ language: "sw", label: "Kiswahili", status: "ready", src: "/api/media/videos/stream-caption-ready/captions/sw.vtt" }] };
    },
    translateUi: (key, variables, fallback) => key === "video.playerLabel" ? `Video ya bidhaa: ${variables.title}` : fallback,
    windowObject: targetWindow,
    documentObject: targetDocument
  });

  controller.bind(targetDocument);
  const playbackObserver = observers.find((entry) => Array.isArray(entry.options.threshold) && entry.options.threshold.includes(0.55));
  playbackObserver.callback([{
    target: node,
    isIntersecting: true,
    intersectionRatio: 0.9,
    boundingClientRect: { top: 100, height: 500 },
    rootBounds: { top: 0, height: 800 }
  }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(player, null);
  assert.equal(playCalls, 0);

  nodeListeners.get("click")({
    type: "click",
    target: { matches: () => false },
    preventDefault: () => {},
    stopPropagation: () => {}
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(player, video);
  assert.equal(playCalls, 1);
  assert.equal(captionRequests, 1);
  assert.equal(captionTracks.length, 1);
  assert.equal(captionTracks[0].kind, "captions");
  assert.equal(captionTracks[0].srclang, "sw");
  assert.equal(captionTracks[0].default, true);
  assert.equal(nodeAttributes.get("role"), "group");
  assert.equal(nodeAttributes.has("tabindex"), false);
  assert.equal(videoAttributes.get("aria-label"), "Video ya bidhaa: Nguo mpya");
});

test("product photo preparation bounds decoded image memory and accepts AVIF", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");

  assert.match(appSource, /"image\/avif"/);
  assert.match(appSource, /purpose !== "product" && file\.size <= settings\.targetBytes/);
  assert.doesNotMatch(appSource, /if \(file\.size <= settings\.targetBytes && !isHeicLikeFile\(file\)\)/);
  assert.match(appSource, /finally \{\s*image\.src = "";\s*\}/);
});

test("seller analytics dashboard uses real evidence and dedicated subpages", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "admin", "ui.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(__dirname, "..", "backend", "server.js"), "utf8");
  const databaseSource = fs.readFileSync(path.join(__dirname, "..", "backend", "db.js"), "utf8");
  const goalMigration = fs.readFileSync(path.join(__dirname, "..", "backend", "migrations", "commerce-goals.js"), "utf8");
  const goalTransitionMigration = fs.readFileSync(path.join(__dirname, "..", "backend", "migrations", "commerce-goal-transitions.js"), "utf8");

  assert.match(source, /periodCurrent\.sales/);
  assert.match(source, /sellerState\.tab === "demand"/);
  assert.match(source, /const demandProductItem = entry =>/);
  assert.match(source, /const appendSizeShareInsight = \(node, entries\) =>/);
  assert.match(source, /const actionableInquiries = Math\.max/);
  assert.match(source, /productCountBasis/);
  assert.match(source, /rows\(data\.topProducts\)/);
  assert.match(source, /productDemandSignals/);
  assert.match(source, /productOpportunities/);
  assert.match(source, /unresolvedDemand/);
  assert.match(source, /videoCommerceActions > 0 \|\| videoProductClicks > 0/);
  assert.match(source, /analytics-adaptive-layer/);
  assert.match(source, /activeOpportunities\.length/);
  assert.match(source, /resolveCommerceGoal/);
  assert.match(source, /activeGoals\[0\]/);
  assert.match(serverSource, /postgresStore\.upsertCommerceGoal/);
  assert.match(serverSource, /completeCommerceGoalsForOrder/);
  assert.match(databaseSource, /g\.user_id=\$1/);
  assert.match(databaseSource, /\(\$3='' OR g\.goal_id=\$3\)/);
  assert.match(databaseSource, /transitionCommerceGoalsWithClient/);
  assert.match(goalMigration, /status IN \('looking','matched','contacted','ordered'\)/);
  assert.match(goalTransitionMigration, /CREATE TABLE IF NOT EXISTS commerce_goal_transitions/);
  assert.doesNotMatch(source, /1,248|2,840,000|148 requests/);
});
test("conversation commerce renders canonical live order state without owning order truth", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "chat", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "chat", "controller.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");

  assert.match(serverSource, /function buildConversationId\(senderId, receiverId\)[\s\S]*?sort\(\)\.join\("::"\)/);
  assert.doesNotMatch(serverSource, /function buildConversationId\(senderId, receiverId, productId\)/);
  assert.match(appSource, /function getConversationOrders\(context = null\)/);
  assert.match(appSource, /order\?\.sellerUsername === withUser \|\| order\?\.buyerUsername === withUser/);
  assert.match(uiSource, /renderConversationOrderCards\(activeOrders\)/);
  assert.match(uiSource, /deps\.getOrderLifecycleMeta\?\.\(order\)/);
  assert.match(uiSource, /deps\.getOrderActionButtons\?\.\(order\)/);
  assert.match(uiSource, /data-chat-open-product=/);
  assert.match(controllerSource, /await deps\.refreshOrdersState\?\.\(\)/);
  assert.doesNotMatch(uiSource, /createOrder\(/);
});

test("conversation commerce offers use canonical API state and participant actions", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "chat", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "chat", "controller.js"), "utf8");

  assert.match(appSource, /async function refreshConversationOffersState\(\)/);
  assert.match(appSource, /loadConversationOffers\(withUser\)/);
  assert.match(uiSource, /function renderConversationOfferCards\(offers = \[\], context = null\)/);
  assert.match(uiSource, /data-offer-create-form/);
  assert.match(uiSource, /data-offer-action="ACCEPT"/);
  assert.match(uiSource, /data-offer-counter=/);
  assert.match(uiSource, /data-offer-checkout=/);
  assert.match(controllerSource, /createConversationOffer\(/);
  assert.match(controllerSource, /transitionConversationOffer\(/);
  assert.match(controllerSource, /createOfferIdempotencyKey/);
  assert.match(controllerSource, /acceptedOfferId: button\.dataset\.offerCheckout/);
  assert.match(appSource, /acceptedOfferId: state\.acceptedOfferId \|\| undefined/);
  assert.match(appSource, /reservationOrderId: paymentIntentState\.reservationOrderId/);
  assert.doesNotMatch(controllerSource, /createOrder\(/);
});

test("conversation commerce availability uses canonical state without inventing variant stock", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "chat", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "chat", "controller.js"), "utf8");
  const clientSource = fs.readFileSync(path.join(root, "src", "api", "communications-client.js"), "utf8");

  assert.match(appSource, /async function refreshConversationAvailabilityState\(\)/);
  assert.match(appSource, /loadConversationAvailabilityRequests\(withUser\)/);
  assert.match(uiSource, /function renderConversationAvailabilityCards\(requests = \[\], context = null\)/);
  assert.match(uiSource, /data-availability-create-form/);
  assert.match(uiSource, /data-availability-action="AVAILABLE"/);
  assert.match(uiSource, /data-availability-action="OUT_OF_STOCK"/);
  assert.match(uiSource, /data-availability-alternative-form/);
  assert.match(controllerSource, /createConversationAvailabilityRequest/);
  assert.match(controllerSource, /transitionConversationAvailabilityRequest/);
  assert.match(clientSource, /conversation-availability/);
  assert.doesNotMatch(uiSource, /variantStock/);
});

test("conversation commerce still-looking card resolves canonical self-scoped goals", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "chat", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "chat", "controller.js"), "utf8");
  const serverSource = fs.readFileSync(path.join(root, "backend", "server.js"), "utf8");
  const databaseSource = fs.readFileSync(path.join(root, "backend", "db.js"), "utf8");

  assert.match(serverSource, /url\.pathname === "\/api\/commerce\/goals"/);
  assert.match(serverSource, /readCommerceGoals\(user\.username/);
  assert.match(databaseSource, /WHERE g\.user_id=\$1 AND g\.status IN/);
  assert.match(dataSource, /async loadCommerceGoals\(limit = 10\)/);
  assert.match(dataSource, /assertPersonAccess\(\)/);
  assert.match(appSource, /function getConversationCommerceGoal\(context = null\)/);
  assert.match(appSource, /async function refreshCommerceGoalsState\(\)/);
  assert.match(uiSource, /function renderConversationCommerceGoal\(goal = null\)/);
  assert.match(uiSource, /data-commerce-goal-resolve="found"/);
  assert.match(uiSource, /data-commerce-goal-resolve="stopped"/);
  assert.match(controllerSource, /resolveConversationCommerceGoal/);
  assert.match(controllerSource, /deps\.dataLayer\.resolveCommerceGoal/);
  assert.match(controllerSource, /deps\.refreshCommerceGoalsState/);
  assert.doesNotMatch(uiSource, /commerce_goals/);
});

test("conversation assistant search reuses canonical product query and demand collection", () => {
  const root = path.resolve(__dirname, "..");
  const appSource = fs.readFileSync(path.join(root, "app.js"), "utf8");
  const dataSource = fs.readFileSync(path.join(root, "data-service.js"), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src", "chat", "ui.js"), "utf8");
  const controllerSource = fs.readFileSync(path.join(root, "src", "chat", "controller.js"), "utf8");

  assert.match(dataSource, /async queryProductsPage\(options = \{\}\)/);
  assert.match(dataSource, /state\.products = sortProductsNewestFirst\(mergeUniqueProducts/);
  assert.match(uiSource, /function renderAssistantProductFinder\(\)/);
  assert.match(uiSource, /data-assistant-search-form/);
  assert.match(uiSource, /data-assistant-ask-seller=/);
  assert.match(controllerSource, /deps\.dataLayer\.queryProductsPage\(\{ query, page: 1, limit: priceContext \? 24 : 4, force: true \}\)/);
  assert.match(controllerSource, /product\?\.availability !== "sold_out"/);
  assert.match(controllerSource, /source: "conversation_assistant"/);
  assert.match(controllerSource, /setAssistantSearchQuery/);
  assert.match(controllerSource, /if \(product\) openProductChat\(product\)/);
  assert.match(uiSource, /data-availability-find-alternative=/);
  assert.match(controllerSource, /searchProductsFromConversationQuery/);
  assert.match(appSource, /openProfileMessageFinder/);
  assert.match(appSource, /syncAssistantSearchProducts/);
  assert.doesNotMatch(controllerSource, /fetch\(/);
});
