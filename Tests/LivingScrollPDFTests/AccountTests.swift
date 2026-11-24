import Foundation
import XCTest
@testable import LivingScrollPDF

final class AccountTests: XCTestCase {
    private func account(plan: String = "free", until: Date? = nil, verified: Date? = nil,
                         used: Int = 0, remaining: Int? = 5) -> AccountSnapshot {
        AccountSnapshot(accountID: "acct-test", email: "person@example.com", plan: plan,
                        memberUntil: until, membershipVerifiedAt: verified, todayUsed: used,
                        todayLimit: plan == "member" ? nil : 5, todayRemaining: remaining, serverDay: "2026-11-25")
    }

    func testSessionStoreKeepsTokenInInjectedStore() throws {
        let store = MemorySessionStore()
        let session = AccountSession(token: "secret-token", expiresAt: Date(timeIntervalSince1970: 100), account: account())
        store.save(session)
        XCTAssertEqual(store.load(), session)
        store.remove()
        XCTAssertNil(store.load())
    }

    func testMembershipRequiresVerifiedServerStateAndHasSevenDayOfflineGrace() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:], now: now))
        let verified = now.addingTimeInterval(-Membership.offlineGrace + 1)
        Membership.updateMirror(account(plan: "member", until: now.addingTimeInterval(-10), verified: verified), defaults: defaults)
        XCTAssertTrue(Membership.allows(.cropSection, defaults: defaults, environment: [:], now: now))
        let boundary = verified.addingTimeInterval(Membership.offlineGrace)
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:], now: boundary))
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:], now: boundary.addingTimeInterval(1)))
        XCTAssertFalse(Membership.allowsSnapshot(account(plan: "member"), now: now))
    }

    func testDebugMembershipOverrideIsExplicit() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: ["LSP_MEMBERSHIP_ACTIVE": "0"]))
        #if DEBUG
        XCTAssertTrue(Membership.allows(.cropSection, defaults: defaults, environment: ["LSP_MEMBERSHIP_ACTIVE": "1"]))
#else
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: ["LSP_MEMBERSHIP_ACTIVE": "1"]))
        #endif
    }

    func testLocalLedgerDoesNotSpendOnCancelOrFailureAndReconcilesPendingEvents() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.usage")
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertTrue(ledger.canStartCapture(isMember: false, now: now))
        XCTAssertEqual(ledger.used, 0)
        ledger.recordSuccess(captureID: "capture-1", now: now)
        XCTAssertEqual(ledger.used, 1)
        XCTAssertEqual(ledger.pending.count, 1)
        ledger.reconcile(serverDay: LocalUsageLedger.serverDay(for: now), serverUsed: 1)
        XCTAssertEqual(ledger.used, 1)
        XCTAssertTrue(ledger.pending.isEmpty)
    }

    func testLocalLedgerBlocksBeforeSixthCapture() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.limit")
        let now = Date(timeIntervalSince1970: 1_000_000)
        for index in 0..<5 { ledger.recordSuccess(captureID: "capture-\(index)", now: now) }
        XCTAssertFalse(ledger.canStartCapture(isMember: false, now: now))
        XCTAssertTrue(ledger.canStartCapture(isMember: true, now: now))
    }

    func testLocalLedgerNamespacesStayIndependentAndPendingSurvivesMidnight() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let first = LocalUsageLedger(defaults: defaults, namespace: "test.first")
        let second = LocalUsageLedger(defaults: defaults, namespace: "test.second")
        let beforeMidnight = ISO8601DateFormatter().date(from: "2026-11-24T15:59:59Z")!
        let afterMidnight = ISO8601DateFormatter().date(from: "2026-11-24T16:00:00Z")!
        first.recordSuccess(captureID: "capture-1", now: beforeMidnight)
        XCTAssertEqual(first.used, 1)
        XCTAssertEqual(second.used, 0)
        XCTAssertEqual(first.pending.count, 1)
        XCTAssertEqual(first.canStartCapture(isMember: false, now: afterMidnight), true)
        XCTAssertEqual(first.used, 0)
        XCTAssertEqual(first.pending.map(\.captureID), ["capture-1"])
    }

    func testLocalLedgerDoesNotCarryPendingCapturesToAnotherAccount() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.owner")
        ledger.bind(accountID: "acct-a", serverDay: "2026-11-25", serverUsed: 0)
        ledger.recordSuccess(captureID: "private-a", now: Date(timeIntervalSince1970: 1_000_000))
        XCTAssertEqual(ledger.pending.map(\.captureID), ["private-a"])
        ledger.bind(accountID: "acct-b", serverDay: "2026-11-25", serverUsed: 2)
        XCTAssertEqual(ledger.ownerID, "acct-b")
        XCTAssertTrue(ledger.pending.isEmpty)
        XCTAssertEqual(ledger.used, 2)
    }

    func testServerErrorCodesUseHumanReadableMessages() {
        XCTAssertEqual(AccountAPIError.requestFailed("rate_limited").localizedDescription,
                       L("请求太频繁，请稍后再试。", "Too many requests. Try again later."))
        XCTAssertEqual(AccountAPIError.requestFailed("unknown_code").localizedDescription,
                       L("操作没完成，请稍后再试。", "The operation could not be completed. Try again later."))
    }

    @MainActor
    func testAccountAPIUsesServerEndpointAndParsesAccountState() async throws {
        var seen: URLRequest?
        let api = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            seen = request
            let payload = """
            {"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":2,"today_limit":5,"today_remaining":3,"server_day":"2026-11-25"}
            """.data(using: .utf8)!
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let snapshot = try await api.me(token: "token")
        XCTAssertEqual(snapshot.todayRemaining, 3)
        XCTAssertEqual(seen?.value(forHTTPHeaderField: "Authorization"), "Bearer token")
    }

    @MainActor
    func testRefreshDoesNotTurnUnverifiedMemberIntoAValidMembership() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MemorySessionStore()
        let session = AccountSession(token: "token", expiresAt: Date().addingTimeInterval(3600), account: account())
        store.save(session)
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.refresh")
        let api = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            let payload = """
            {"account_id":"acct-test","email":"person@example.com","plan":"member","member_until":null,"membership_verified_at":null,"today_used":0,"today_limit":null,"today_remaining":null,"server_day":"2026-11-25"}
            """.data(using: .utf8)!
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let manager = AccountManager(store: store, api: api, ledger: ledger, defaults: defaults)
        manager.load()
        try await manager.refresh()
        XCTAssertFalse(Membership.allowsSnapshot(manager.account))
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:]))
    }

    @MainActor
    func testOfflineCaptureQueuesAndRefreshReportsItBeforeApplyingServerUsage() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MemorySessionStore()
        let session = AccountSession(token: "token", expiresAt: Date().addingTimeInterval(3600), account: account())
        store.save(session)
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.offline")
        var paths: [String] = []
        let api = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            paths.append(request.url?.path ?? "")
            if request.url?.path == "/usage/consume" { throw URLError(.notConnectedToInternet) }
            let payload: Data
            if request.url?.path == "/me" {
                payload = """
                {"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":0,"today_limit":5,"today_remaining":5,"server_day":"2026-11-25"}
                """.data(using: .utf8)!
            } else {
                payload = """
                {"me":{"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":0,"today_limit":5,"today_remaining":5,"server_day":"2026-11-25"}}
                """.data(using: .utf8)!
            }
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let manager = AccountManager(store: store, api: api, ledger: ledger, defaults: defaults)
        manager.load()
        await manager.recordSuccessfulCapture("offline-capture")
        XCTAssertEqual(ledger.used, 1)
        XCTAssertEqual(ledger.pending.map(\.captureID), ["offline-capture"])
        XCTAssertEqual(manager.account?.todayUsed, 1)
        try await manager.refresh()
        XCTAssertTrue(paths.contains("/usage/reconcile"))
        XCTAssertTrue(ledger.pending.isEmpty)
        XCTAssertEqual(ledger.used, 0)
    }
}
