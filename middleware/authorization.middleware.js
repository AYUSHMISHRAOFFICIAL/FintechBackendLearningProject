function authorizeRoles(...allowedRoles) {
    return (req, res, next) => {
        if (!req.user || !req.user.role) {
            return res.status(403).json({
                success: false,
                message: "Access denied"
            });
        }

        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: "Insufficient permissions"
            });
        }

        return next();
    };
}

function authorizeSelfOrAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({
            success: false,
            message: "Authentication required"
        });
    }

    const requestedUserId = Number(req.params.id);
    const authenticatedUserId = Number(req.user.id);

    const isValidRequestedId =
        Number.isInteger(requestedUserId) && requestedUserId > 0;

    const isOwner = isValidRequestedId &&
        requestedUserId === authenticatedUserId;

    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
        return res.status(403).json({
            success: false,
            message: "You are not authorized to access this user"
        });
    }

    return next();
}

module.exports = {
    authorizeRoles,
    authorizeSelfOrAdmin
};
