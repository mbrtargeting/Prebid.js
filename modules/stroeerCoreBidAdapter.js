import {
  buildUrl,
  cleanObj,
  deepAccess,
  deepSetValue,
  generateUUID,
  getWindowSelf,
  getWindowTop,
  insertElement,
  isEmpty,
  isPlainObject,
  isStr,
  logWarn,
  pick
} from '../src/utils.js';
import { registerBidder } from '../src/adapters/bidderFactory.js';
import { ajax } from '../src/ajax.js';
import { BANNER, VIDEO } from '../src/mediaTypes.js';
import { getGlobal } from '../src/prebidGlobal.js';
import { config } from '../src/config.js';
import { getBoundingClientRect } from '../libraries/boundingClientRect/boundingClientRect.js';
import { createCrypter } from '../libraries/stroeerUtils/crypter.ts';

const GVL_ID = 136;
const BIDDER_CODE = 'stroeerCore';
const DEFAULT_HOST = 'hb.adscale.de';
const DEFAULT_PATH = '/dsh';
const DEFAULT_PORT = '';
const DEFAULT_PROTOCOL = 'https';

// The properties of ortb2Imp.video that are of any use. Anything else is dropped. Notably absent are
// mimes and w/h, which are already sent as vid.mim and vid.siz.
const ORTB_VIDEO_PROPS = [
  'api',
  'delivery',
  'linearity',
  'maxbitrate',
  'maxduration',
  'maxseq',
  'minduration',
  'minbitrate',
  'placement',
  'playbackmethod',
  'plcmt',
  'poddedupe',
  'poddur',
  'podid',
  'podseq',
  'pos',
  'protocols',
  'sequence',
  'skip',
  'slotinpod',
  'startdelay',
];

const _externalCrypter = createCrypter('c2xzRWh5NXhpZmxndTRxYWZjY2NqZGNhTW1uZGZya3Y=', 'eWRpdkFoa2tub3p5b2dscGttamIySGhkZ21jcmg0Znk=');
const _internalCrypter = createCrypter('1AE180CBC19A8CFEB7E1FCC000A10F5D892A887A2D9=', '0379698055BD41FD05AC543A3AAAD6589BC6E1B3626=');

const isMainPageAccessible = () => getMostAccessibleTopWindow() === getWindowTop();

function getStroeerCore() {
  let win = getWindowSelf();

  try {
    while (!win.stroeerCore && getWindowTop() !== win && win.parent.location.href.length) {
      win = win.parent;
    }
  } catch (ignore) {
  }

  win.stroeerCore = win.stroeerCore || {};
  return win.stroeerCore;
}

function getMostAccessibleTopWindow() {
  let res = getWindowSelf();

  try {
    while (getWindowTop().top !== res && res.parent.location.href.length) {
      res = res.parent;
    }
  } catch (ignore) {
  }

  return res;
}

function elementInView(elementId) {
  const resolveElement = (elId) => {
    let slotInfo;
    let win = getWindowSelf();
    if (win.SDG && (slotInfo = win.SDG.Wrapper.getSlotByName(elId)) !== null) {
      return slotInfo.containerNode;
    } else {
      return win.document.getElementById(elId);
    }
  };

  const visibleInWindow = (el, win) => {
    const rect = getBoundingClientRect(el);
    const inView = (rect.top + rect.height >= 0) && (rect.top <= win.innerHeight);

    if (win !== win.parent) {
      return inView && visibleInWindow(win.frameElement, win.parent);
    }

    return inView;
  };

  try {
    return visibleInWindow(resolveElement(elementId), getWindowSelf());
  } catch (e) {
    // old browser, element not found, cross-origin etc.
  }
  return undefined;
}

function buildEndpointUrl({ host: hostname = DEFAULT_HOST, port = DEFAULT_PORT, path: pathname = DEFAULT_PATH, protocol = DEFAULT_PROTOCOL }) {
  return buildUrl({ protocol, hostname, port, pathname });
}

function setupGlobalNamespace(anyBid) {
  const stroeerCore = getStroeerCore();
  // Used to lookup publisher's website settings on server-side.
  stroeerCore.anySid = stroeerCore.anySid || anyBid.params.sid;
  // Can be overridden for testing
  stroeerCore.userConnectJsUrl = stroeerCore.userConnectJsUrl || anyBid.params.connectjsurl;
}

function initUserConnect() {
  const stroeerCore = getStroeerCore();

  const sid = stroeerCore.anySid;
  const userConnectJsUrl = (stroeerCore.userConnectJsUrl || 'https://js.adscale.de/userconnect.js');

  const scriptElement = getMostAccessibleTopWindow().document.createElement('script');

  if (sid) {
    scriptElement.setAttribute('data-container-config', JSON.stringify({ slotId: sid }));
  }

  scriptElement.src = userConnectJsUrl;

  insertElement(scriptElement);
}

function hasBanner(bidReq) {
  return (!bidReq.mediaTypes && !bidReq.mediaType) ||
    (bidReq.mediaTypes && bidReq.mediaTypes.banner) ||
    bidReq.mediaType === BANNER;
}

function hasVideo(bidReq) {
  const mediaTypes = bidReq.mediaTypes;
  return mediaTypes &&
    mediaTypes.video &&
    ['instream', 'outstream'].indexOf(mediaTypes.video.context) > -1;
}

function groupBy(array, keyFns) {
  const keys = Object.keys(keyFns);
  const groups = [];

  array.forEach(element => {
    let group = groups.find(group => keys.every(keyName => group.key[keyName] === keyFns[keyName](deepAccess(element, keyName))));
    if (!group) {
      const key = {};
      keys.forEach(name => {
        key[name] = keyFns[name](deepAccess(element, name));
      });
      group = { key, values: [] };
      groups.push(group);
    }
    group.values.push(element);
  });

  return groups;
}

function getVersionValues(win) {
  const pbjs = getGlobal();
  return {
    yl: win.YLHH?.bidder?.settings?.version,
    pb: pbjs.version,
    mt: win.SDG?.version
  };
}

function divideBidRequestsBySsat(bidRequests) {
  return groupBy(bidRequests, { 'params.ssat': value => value !== 1 }).map(group => group.values);
}

export const spec = {
  code: BIDDER_CODE,
  gvlid: GVL_ID,
  supportedMediaTypes: [BANNER, VIDEO],
  alwaysHasCapacity: true,

  isBidRequestValid: (function () {
    const validators = [];

    const createValidator = (checkFn, msg) => {
      return (bidRequest) => {
        if (checkFn(bidRequest)) {
          return true;
        } else {
          logWarn(`${BIDDER_CODE}: Bid setup for ${bidRequest.adUnitCode} is invalid: ${msg}`);
          return false;
        }
      };
    };

    function hasValidMediaType(bidReq) {
      return hasBanner(bidReq) || hasVideo(bidReq);
    }

    validators.push(createValidator((bidReq) => hasValidMediaType(bidReq),
      'the media type is invalid'));
    validators.push(createValidator((bidReq) => typeof bidReq.params === 'object',
      'the custom params does not exist'));
    validators.push(createValidator((bidReq) => isStr(bidReq.params.sid),
      'the sid field must be a string'));
    validators.push(createValidator((bidReq) => bidReq.params.ssat === undefined || [1, 2].indexOf(bidReq.params.ssat) > -1,
      'the ssat field is invalid (must be 1 or 2)'));

    return function (bidRequest) {
      return validators.every(f => f(bidRequest));
    };
  }()),

  buildRequests: function (validBidRequests = [], bidderRequest) {
    const anyBid = bidderRequest.bids[0];
    const win = getWindowSelf();

    setupGlobalNamespace(anyBid);

    const refererInfo = bidderRequest.refererInfo;

    const commonPayload = {
      id: generateUUID(),
      ref: refererInfo.ref,
      mpa: isMainPageAccessible(),
      ver: getVersionValues(win),
      timeout: bidderRequest.timeout - (Date.now() - bidderRequest.auctionStart),
      ab: win['yieldlove_ab'],
      kvg: getGlobalKeyValues(),
      url: refererInfo.page,
      schain: deepAccess(bidderRequest, 'ortb2.source.ext.schain'),
    };

    const user = cleanObj({
      data: deepAccess(bidderRequest, 'ortb2.user.data'),
      eids: anyBid.userIdAsEids,
    });

    if (!isEmpty(user)) {
      commonPayload.user = user;
    }

    const gdprConsent = bidderRequest.gdprConsent;
    if (gdprConsent) {
      commonPayload.gdpr = {
        consent: gdprConsent.consentString,
        applies: gdprConsent.gdprApplies
      };
    }

    const ORTB2_PATHS = ['regs.ext.dsa', 'device.ext.cdep', 'source.tid', 'site.ext', 'device.ifa'];
    copyDeepPaths(commonPayload, bidderRequest.ortb2, ORTB2_PATHS, 'ortb2');

    const serverRequestInfos = [];
    const endpointUrl = buildEndpointUrl(anyBid.params);

    addServerRequestInfos(hasBanner, bidRequest => ({ ban: createBannerObject(bidRequest) }));
    addServerRequestInfos(hasVideo, bidRequest => ({ vid: createVideoObject(bidRequest) }));

    return serverRequestInfos;

    function addServerRequestInfos(filterFn, customAttrsFn) {
      // Currently, no support for video when ssat=1. We still send but they will be dropped on the server side.
      const dividedBidRequests = divideBidRequestsBySsat(validBidRequests.filter(filterFn));
      dividedBidRequests.forEach(bidRequests => {
        serverRequestInfos.push({
          method: 'POST', url: endpointUrl, data: createPayload(bidRequests, customAttrsFn)
        });
      });
    }

    function createPayload(bidRequests, customAttrsFn) {
      const bidRequestWithSsat = bidRequests.find(bidRequest => bidRequest.params.ssat);

      const payload = {
        ssat: bidRequestWithSsat ? bidRequestWithSsat.params.ssat : undefined,
        ...commonPayload
      };

      payload.bids = bidRequests.map(bidRequest => {
        const metaTagPosition = win.YLHH?.bidder?.tag?.getMetaTagPositionBy(bidRequest.adUnitCode) ?? bidRequest.adUnitCode;

        const bid = {
          // siz: [] - Still supported on the backend for backwards compatibility (size of banner bid)
          bid: bidRequest.bidId,
          sid: bidRequest.params.sid,
          viz: elementInView(metaTagPosition),
          ctx: getContextFromSDG(metaTagPosition),
          kvl: getLocalKeyValues(metaTagPosition),
          sfp: bidRequest.params.sfp,
          tid: bidRequest.transactionId,
        };

        setOrtb2Imp(bid, bidRequest);

        return Object.assign(bid, customAttrsFn(bidRequest));
      });

      return payload;
    }

    function setOrtb2Imp(bid, bidRequest) {
      const ortb2Imp = bidRequest.ortb2Imp;

      copyDeepPaths(bid, ortb2Imp, ['ext.gpid'], 'ortb2Imp');

      const ortb2ImpVideo = pick(ortb2Imp?.video || {}, ORTB_VIDEO_PROPS);
      if (!isEmpty(ortb2ImpVideo)) {
        deepSetValue(bid, 'ortb2Imp.video', ortb2ImpVideo);
      }
    }

    function getContextFromSDG(metaTagPosition) {
      if (win.SDG) {
        return {
          position: metaTagPosition,
          adUnits: getAdUnits(metaTagPosition),
          zone: getZone(metaTagPosition),
          pageType: getPageType(metaTagPosition),
        };
      }
    }

    function bannerBidSizes(bid) {
      return deepAccess(bid, 'mediaTypes.banner.sizes') || bid.sizes /* for prebid < 3 */ || [];
    }

    function createVideoObject(bidRequest) {
      const video = deepAccess(bidRequest, 'mediaTypes.video') || {};
      return {
        ctx: video.context,
        siz: video.playerSize,
        mim: video.mimes,
        fp: createFloorPriceObject(VIDEO, [video.playerSize], bidRequest)
      };
    }

    function createBannerObject(bidRequest) {
      const sizes = bannerBidSizes(bidRequest);
      return {
        siz: sizes,
        fp: createFloorPriceObject(BANNER, sizes, bidRequest)
      };
    }

    function createFloorPriceObject(mediaType, sizes, bidRequest) {
      if (!bidRequest.getFloor) {
        return undefined;
      }

      const defaultFloor = bidRequest.getFloor({
        currency: 'EUR',
        mediaType: mediaType,
        size: '*'
      });

      const sizeFloors = sizes.map(size => {
        const floor = bidRequest.getFloor({
          currency: 'EUR',
          mediaType: mediaType,
          size: [size[0], size[1]]
        });
        return Object.assign({}, floor, { size: size });
      });

      const floorWithCurrency = [defaultFloor].concat(sizeFloors).find(floor => floor.currency);

      if (!floorWithCurrency) {
        return undefined;
      }

      const currency = floorWithCurrency.currency;
      const defaultFloorPrice = defaultFloor.currency === currency ? defaultFloor.floor : undefined;

      return {
        def: defaultFloorPrice,
        cur: currency,
        siz: sizeFloors
          .filter(sizeFloor => sizeFloor.currency === currency)
          .filter(sizeFloor => sizeFloor.floor !== defaultFloorPrice)
          .map(sizeFloor => ({
            w: sizeFloor.size[0],
            h: sizeFloor.size[1],
            p: sizeFloor.floor
          }))
      };
    }

    function getPageType(position) {
      try {
        return win.SDG.Wrapper.getSlotByName(position).getPageType();
      } catch (e) {
        return undefined;
      }
    }

    function getZone(position) {
      try {
        return win.SDG.Wrapper.getSlotByName(position).getZone();
      } catch (e) {
        return undefined;
      }
    }

    function getAdUnits(position) {
      try {
        return win.SDG.Wrapper.getSlotByName(position).getAdUnits();
      } catch (e) {
        return undefined;
      }
    }

    function getGlobalKeyValues() {
      const kvgConfig = config.getConfig('kvg');
      const configKeyValues = isPlainObject(kvgConfig) ? getValidKeyValues(kvgConfig) : {};
      let metaTagKeyValues = {};

      try {
        metaTagKeyValues = getValidKeyValues(win.SDG.Wrapper.getFilteredKeyValues());
      } catch (ignore) {
      }

      return { ...metaTagKeyValues, ...configKeyValues };
    }

    function getLocalKeyValues(metaTagPosition) {
      try {
        return getValidKeyValues(win.SDG.Wrapper.getSlotByName(metaTagPosition).getFilteredKeyValues());
      } catch (e) {
        return undefined;
      }
    }

    function getValidKeyValues(allKeyValues) {
      const validKeys = Object.keys(allKeyValues).filter((key) => isValidValuesForKeyValue(allKeyValues[key]));
      return validKeys.reduce((keyValues, key) => ({ ...keyValues, [key]: allKeyValues[key] }), {});
    }

    function isValidValuesForKeyValue(values) {
      return Array.isArray(values) && values.every((v) => typeof v === 'string' || typeof v === 'number');
    }

    function copyDeepPaths(target, source, paths, targetPrefix = '') {
      paths.forEach(path => {
        const value = deepAccess(source, path);
        if (value !== undefined) {
          const targetPath = targetPrefix
            ? `${targetPrefix}.${path}`
            : path;

          deepSetValue(target, targetPath, value);
        }
      });
    }
  },

  interpretResponse: function (serverResponse) {
    const bids = [];

    if (serverResponse.body && typeof serverResponse.body === 'object') {
      if (serverResponse.body.tep) {
        ajax(serverResponse.body.tep, () => {
        });
      }

      serverResponse.body.bids.forEach(bidResponse => {
        const cpm = bidResponse.cpm || 0;
        const mediaType = bidResponse.vastXml != null ? VIDEO : BANNER;

        const bid = {
          // Prebid fields
          requestId: bidResponse.bidId,
          cpm: cpm,
          width: bidResponse.width || 0,
          height: bidResponse.height || 0,
          ttl: 300 /* 5 minutes */,
          currency: 'EUR',
          netRevenue: true,
          creativeId: '',
          mediaType,
          meta: {
            // contains advertiserDomains, dsa, campaignType, formatName, etc
            ...bidResponse.meta
          },

          // Custom fields
          cpm2: bidResponse.cpm2 || 0,
          floor: bidResponse.floor || cpm,
          maxprice: bidResponse.maxprice || cpm,
          exchangeRate: bidResponse.exchangeRate,
          nurl: bidResponse.nurl,
          originalAd: bidResponse.ad,
          tracking: bidResponse.tracking,
          rb: bidResponse.rb,
          generateAd: function ({ auctionPrice, firstBid, secondBid, thirdBid }) {
            let sspAuctionPrice = auctionPrice;

            if (this.exchangeRate && this.exchangeRate !== 1) {
              auctionPrice = (parseFloat(auctionPrice) * this.exchangeRate).toFixed(4);
            }

            auctionPrice = tunePrice(auctionPrice);
            sspAuctionPrice = tunePrice(sspAuctionPrice);

            const sspFirstBid = firstBid == null ? '' : _internalCrypter(this.adId, tunePrice(firstBid).toString());
            const sspSecondBid = secondBid == null ? '' : _internalCrypter(this.adId, tunePrice(secondBid).toString());
            const sspThirdBid = thirdBid == null ? '' : _internalCrypter(this.adId, tunePrice(thirdBid).toString());

            // note: adId provided by prebid elsewhere (same as bidId)
            return this.originalAd
              .replace(/\${AUCTION_PRICE:ENC}/g, _externalCrypter(this.adId, auctionPrice.toString()))
              .replace(/\${SSP_AUCTION_PRICE:ENC}/g, _internalCrypter(this.adId, sspAuctionPrice.toString()))
              .replace(/\${FIRST_BID:ENC}/g, sspFirstBid)
              .replace(/\${SECOND_BID:ENC}/g, sspSecondBid)
              .replace(/\${THIRD_BID:ENC}/g, sspThirdBid)
              .replace(/\${AUCTION_PRICE}/g, auctionPrice);
          }
        };

        if (mediaType === VIDEO) {
          bid.vastXml = bidResponse.vastXml;
        } else {
          bid.ad = bidResponse.ad;
        }

        if (bidResponse.bidPriceOptimisation) {
          bids.push(Object.assign(bid, bidResponse.bidPriceOptimisation));
        } else {
          bids.push(bid);
        }
      });
    }

    return bids;
  },

  getUserSyncs: function (syncOptions, serverResponses) {
    // WARNING: we are breaking rules by inserting sync elements ourselves instead of prebid.
    // This is ok as we are using our private prebid.js build.

    if (serverResponses.length > 0) {
      // We have a response so almost guaranteed we have cookie, etc.
      initUserConnect();
    }

    return [];
  }
};

registerBidder(spec);

function tunePrice(price) {
  const ENCRYPTION_SIZE_LIMIT = 8;
  const str = String(price);
  if (str.length <= ENCRYPTION_SIZE_LIMIT) {
    return price;
  }

  const throwError = () => {
    throw new Error(`unable to truncate ${price} to fit into 8 bytes`);
  };
  const sides = str.split('.');

  if (sides.length === 2) {
    const integerPart = sides[0].trim();
    let fractionalPart = sides[1].trim();

    const bytesRemaining = ENCRYPTION_SIZE_LIMIT - integerPart.length;

    // room '.' and at least two fraction digits
    if (bytesRemaining > 2) fractionalPart = fractionalPart.substring(0, bytesRemaining - 1);
    // room for '.' and first fraction digit. Can only accept if second fraction digit is zero.
    else if (bytesRemaining === 2 && (fractionalPart.charAt(1) === '0')) fractionalPart = fractionalPart.charAt(0);
    // no more room for '.' or fraction digit. Only accept if first and second fraction digits are zero.
    else if (bytesRemaining >= 0 && bytesRemaining < 2 && fractionalPart.charAt(0) === '0' && fractionalPart.charAt(1) === '0') fractionalPart = '';
    else throwError();

    const newPrice = integerPart + (fractionalPart.length > 0 ? '.' + fractionalPart : '');
    logWarn(`truncated price ${price} to ${newPrice} to fit into 8 bytes`);
    return newPrice;
  }

  throwError();
}
