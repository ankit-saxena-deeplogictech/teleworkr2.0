/**
 * Needs Tekmonks Unified Login to work.
 *
 * Operations are
 *  op - getotk - Returns one time key which can be passed to Unified login
 *  op - verify - Verifies the incoming JWT. This needs the following params
 *      op: "verify", jwt: "the JWT token from unified login"
 * (C) 2026 TekMonks. All rights reserved.
 */

const serverutils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const httpClient = require(`${TELEWORKR_CONSTANTS.LIBDIR}/identitytransport.js`);
const dblayer = require(`${TELEWORKR_CONSTANTS.LIBDIR}/dblayer.js`);
const sessions = require(`${TELEWORKR_CONSTANTS.LIBDIR}/sessions.js`);

const LOGIN_LISTENERS_MEMORY_KEY = "__org_monkshu_teleworkr_login_listeners";

exports.doService = async (jsonReq, servObject) => {
    // An explicit false prevents the registry falling back to request fields.
    const result = await _loginAsync(jsonReq, servObject);
    return {...result, tokenflag: !!(result.result && result.session_id && result.tokenflag)};
}

async function _loginAsync(jsonReq, servObject) {
	if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}

    if (jsonReq.op == "getotk") return _getOTK(jsonReq);
    else if (jsonReq.op == "verify") return await _verifyJWT(jsonReq, servObject);
    else return CONSTANTS.FALSE_RESULT;
}

exports.isValidLogin = headers => APIREGISTRY.getExtension("JWTTokenManager").checkToken(exports.getToken(headers));
exports.getID = headers => APIREGISTRY.getExtension("JWTTokenManager").getClaims(headers).id;
exports.getRole = headers => APIREGISTRY.getExtension("JWTTokenManager").getClaims(headers).sub;
exports.getOrg = headers => APIREGISTRY.getExtension("JWTTokenManager").getClaims(headers).org;
exports.getJWT = headers => APIREGISTRY.getExtension("JWTTokenManager").getToken(headers);
exports.getToken = headers => exports.getJWT(headers);

exports.addLoginListener = (modulePath, functionName) => {
	const loginlisteners = CLUSTER_MEMORY.get(LOGIN_LISTENERS_MEMORY_KEY, []);
	loginlisteners.push({modulePath, functionName});
	CLUSTER_MEMORY.set(LOGIN_LISTENERS_MEMORY_KEY, loginlisteners);
}

exports.getKey = headers => APIREGISTRY.getExtension("apikeychecker").getIncomingAPIKey(headers);

exports.getOrgKeys = async headersOrOrg => {
	const orgIn = typeof headersOrOrg == "string" ? headersOrOrg : exports.getOrg(headersOrOrg);
	return await dblayer.getOrgKeys(orgIn);
}

exports.isAPIKeySecure = async function(headers, org) {
	const incomingKey = APIREGISTRY.getExtension("apikeychecker").getIncomingAPIKey(headers);
	const orgKeys = await exports.getOrgKeys(org);
    if (!orgKeys) return false; // no org key found in db
	return orgKeys.includes(incomingKey);
}

exports.isAdmin = headers => (exports.getRole(headers))?.toLowerCase() == TELEWORKR_CONSTANTS.ROLES.ADMIN.toLowerCase();

function _getOTK(_jsonReq) {
    return {...CONSTANTS.TRUE_RESULT, otk: serverutils.generateUUID(false)};
}

async function _verifyJWT(jsonReq, servObject) {
    let tokenValidationResult; try {
        const url = new URL(TELEWORKR_CONSTANTS.CONF.tkmlogin_api);
        url.searchParams.set("jwt", jsonReq.jwt);
        tokenValidationResult = await httpClient.fetch(url);
    } catch (err) {
        LOG.error("Network error validating sign-in.");
        // A8: the IdP is an external dependency and this is its Degraded level —
        // named, so the login screen can banner a break-glass path rather than
        // showing a blank failure.
        return {...CONSTANTS.FALSE_RESULT, degraded: "idp_unreachable"};
    }

	if (!tokenValidationResult.ok) {
        LOG.error("The provider rejected sign-in.");
        return {...CONSTANTS.FALSE_RESULT, degraded: "idp_rejected"};
    }

    let responseJSON;
    try {responseJSON = await tokenValidationResult.json();}
    catch {return {...CONSTANTS.FALSE_RESULT, degraded: "idp_rejected"};}
    if (responseJSON?.result !== true || responseJSON.jwt !== jsonReq.jwt) {
        LOG.error("The sign-in did not match the provider response.");
        return {...CONSTANTS.FALSE_RESULT, degraded: "idp_rejected"};
    }

    try {
        const _decodeBase64 = string => Buffer.from(string, "base64").toString("utf8");
        const jwtClaims = JSON.parse(_decodeBase64(jsonReq.jwt.split(".")[1]));
        if (typeof jwtClaims.id != "string" || !jwtClaims.id.trim() ||
            typeof jwtClaims.org != "string" || !jwtClaims.org.trim()) return CONSTANTS.FALSE_RESULT;
        const finalResult = {...jwtClaims, org: jwtClaims.org.toLowerCase(), ...CONSTANTS.TRUE_RESULT, tokenflag: true,
            remote_ip: servObject?.env?.remoteHost || null, remote_agent: servObject?.env?.remoteAgent || null};
        // Resolve these exclusively from the local directory, never the IdP.
        for (const key of ["session_id", "person_id", "provisioning_status", "access_token", "token_type"]) delete finalResult[key];
        const [known] = await dblayer.getQueryOrThrow("SELECT person_id FROM person WHERE email=?",
            [jwtClaims.id.toLowerCase()]);
        if (known) await sessions.requireFreshAssertionAsync(finalResult.org, known.person_id, jwtClaims.iat);
        await _informLoginListeners(finalResult);
        if (["suspended", "ended"].includes(finalResult.employment_status)) return CONSTANTS.FALSE_RESULT;
        if (finalResult.person_id) {
            const recorded = await sessions.recordSignInAsync({org_id: finalResult.org, person_id: finalResult.person_id,
                ip: finalResult.remote_ip, user_agent: finalResult.remote_agent, provider_login: true, provider_iat: jwtClaims.iat});
            finalResult.session_id = recorded.session_id;
        } else if (finalResult.provisioning_status == "no_org") {
            finalResult.session_id = "bootstrap-" + serverutils.generateUUID(false);
        } else return CONSTANTS.FALSE_RESULT;
        delete finalResult.remote_ip; delete finalResult.remote_agent;
        return finalResult;
    } catch (err) {
        LOG.error("Verified provider sign-in could not establish a session.");
        return CONSTANTS.FALSE_RESULT;
    }
}

const _informLoginListeners = async result => {
	const loginlisteners = CLUSTER_MEMORY.get(LOGIN_LISTENERS_MEMORY_KEY, []);
	for (const listener of loginlisteners) {
		const listenerFunction = require(listener.modulePath)[listener.functionName];
        const listenerFunctionResult = await listenerFunction(result);
		if (!listenerFunctionResult) return false;
	}
    return true;
}

const validateRequest = jsonReq => jsonReq && ((jsonReq.op=="verify" && typeof jsonReq.jwt == "string" && jsonReq.jwt) || jsonReq.op=="getotk");
