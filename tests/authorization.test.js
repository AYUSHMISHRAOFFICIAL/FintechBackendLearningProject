const {
    authorizeRoles,
    authorizeSelfOrAdmin
} = require("../middleware/authorization.middleware");

function createMocks(user = null, params = {}) {
    const req = { user, params };

    const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn()
    };

    const next = jest.fn();

    return { req, res, next };
}

describe("authorizeRoles", () => {
    test("allows an admin", () => {
        const { req, res, next } = createMocks({
            id: 1,
            role: "admin"
        });

        authorizeRoles("admin")(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
    });

    test("blocks a customer from admin-only access", () => {
        const { req, res, next } = createMocks({
            id: 12,
            role: "customer"
        });

        authorizeRoles("admin")(req, res, next);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
    });

    test("blocks a request without authenticated user data", () => {
        const { req, res, next } = createMocks();

        authorizeRoles("admin")(req, res, next);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
    });
});

describe("authorizeSelfOrAdmin", () => {
    test("allows a user to access their own profile", () => {
        const { req, res, next } = createMocks(
            { id: 12, role: "customer" },
            { id: "12" }
        );

        authorizeSelfOrAdmin(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
    });

    test("allows an admin to access another user's profile", () => {
        const { req, res, next } = createMocks(
            { id: 1, role: "admin" },
            { id: "12" }
        );

        authorizeSelfOrAdmin(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
    });

    test("blocks a customer from accessing another user's profile", () => {
        const { req, res, next } = createMocks(
            { id: 13, role: "customer" },
            { id: "12" }
        );

        authorizeSelfOrAdmin(req, res, next);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
    });

    test("returns 401 when no authenticated user exists", () => {
        const { req, res, next } = createMocks(
            null,
            { id: "12" }
        );

        authorizeSelfOrAdmin(req, res, next);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
    });
});
