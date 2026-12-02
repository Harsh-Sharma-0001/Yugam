import proxy from "express-http-proxy";
import { isUserAccountSuspended } from "../../shared/utils/sessionConstants.js";

export const proxyWithHeaders = (serviceUrl) => {
    return proxy(
        serviceUrl,
        {
            proxyReqOptDecorator: (proxyReqOpts, srcReq) => {
                // Strip client-supplied identity / role / institution headers to prevent spoofing
                delete proxyReqOpts.headers["x-user-id"];
                delete proxyReqOpts.headers["x-user-role"];
                delete proxyReqOpts.headers["x-institution-id"];
                delete proxyReqOpts.headers["x-user-name"];
                delete proxyReqOpts.headers["x-user-section"];
                delete proxyReqOpts.headers["x-user-suspended"];

                if (srcReq.user) {
                    proxyReqOpts.headers["x-user-id"] = String(srcReq.user._id || srcReq.user.userId);
                    proxyReqOpts.headers["x-user-role"] = srcReq.user.role || "student";
                    proxyReqOpts.headers["x-institution-id"] = srcReq.user.institutionId || "DEFAULT_COLLEGE";
                    if (isUserAccountSuspended(srcReq.user)) {
                        proxyReqOpts.headers["x-user-suspended"] = "true";
                    }
                    if (srcReq.user.name) {
                        proxyReqOpts.headers["x-user-name"] = encodeURIComponent(srcReq.user.name);
                    }
                    const section = srcReq.user.profile?.section || srcReq.user.section;
                    if (section) {
                        proxyReqOpts.headers["x-user-section"] = encodeURIComponent(section);
                    }
                }

                proxyReqOpts.headers["x-gateway-secret"] = process.env.GATEWAY_INTERNAL_SECRET || "";
                if (srcReq.requestId || srcReq.headers["x-request-id"]) {
                    proxyReqOpts.headers["x-request-id"] = String(
                        srcReq.requestId || srcReq.headers["x-request-id"]
                    );
                }

                if (srcReq.cookies?.session) {
                    proxyReqOpts.headers["x-session-id"] = srcReq.cookies.session;
                }
                return proxyReqOpts;
            }
        }
    );
};
