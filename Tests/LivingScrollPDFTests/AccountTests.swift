import Foundation
import XCTest
@testable import LivingScrollPDF

private func accountTestDate(_ value: String) -> Date {
    let formatter = ISO8601DateFormatter()
    return formatter.date(from: value)!
}

final class AccountTests: XCTestCase {
    private let testNow = accountTestDate("2026-11-25T04:30:00+08:00")

    private func account(plan: String = "free", until: Date? = nil, verified: Date? = nil,
                         used: Int = 0, remaining: Int? = 5) -> AccountSnapshot {
        AccountSnapshot(accountID: "acct-test", email: "person@example.com", plan: plan,
                        memberUntil: until, membershipVerifiedAt: verified, todayUsed: used,
                        todayLimit: plan == "member" ? nil : 5, todayRemaining: remaining,
                        serverDay: LocalUsageLedger.serverDay(for: testNow))
    }

    func testSessionStoreKeepsTokenInInjectedStore() throws {
        let store = MemorySessionStore()
        let session = AccountSession(token: "secret-token", expiresAt: Date(timeIntervalSince1970: 100), account: account())
        store.save(session)
        XCTAssertEqual(store.load(), session)
        store.remove()
        XCTAssertNil(store.load())
    }

    func testAccountSnapshotAndOfflineEventUseStableWireFormats() throws {
        let snapshot = account(plan: "member", until: Date(timeIntervalSince1970: 2_000_000),
                               verified: Date(timeIntervalSince1970: 1_000_000))
        let snapshotData = try JSONEncoder().encode(snapshot)
        let snapshotObject = try XCTUnwrap(JSONSerialization.jsonObject(with: snapshotData) as? [String: Any])
        XCTAssertTrue(snapshotObject["member_until"] is String)
        XCTAssertTrue(snapshotObject["membership_verified_at"] is Double)
        XCTAssertEqual(try JSONDecoder().decode(AccountSnapshot.self, from: snapshotData), snapshot)

        let event = OfflineCaptureEvent(captureID: "wire-capture", at: Date(timeIntervalSince1970: 1_700_000_000))
        let eventData = try JSONEncoder().encode(event)
        let eventObject = try XCTUnwrap(JSONSerialization.jsonObject(with: eventData) as? [String: Any])
        XCTAssertTrue(eventObject["at"] is String)
        XCTAssertEqual(try JSONDecoder().decode(OfflineCaptureEvent.self, from: eventData), event)
    }

    func testMembershipRequiresVerifiedServerStateAndHasSevenDayOfflineGrace() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let now = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:], now: now))
        let verified = now.addingTimeInterval(-Membership.offlineGrace + 1)
        let graceAccount = account(plan: "member", until: now.addingTimeInterval(-10), verified: verified)
        Membership.updateMirror(graceAccount, defaults: defaults)
        XCTAssertTrue(Membership.allows(.cropSection, defaults: defaults, account: graceAccount, environment: [:], now: now))
        let boundary = verified.addingTimeInterval(Membership.offlineGrace)
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, account: graceAccount, environment: [:], now: boundary))
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, account: graceAccount, environment: [:], now: boundary.addingTimeInterval(1)))
        XCTAssertFalse(Membership.allowsSnapshot(account(plan: "member"), now: now))
        defaults.set("member", forKey: Membership.planKey)
        defaults.set(now.addingTimeInterval(30 * 24 * 60 * 60).timeIntervalSince1970, forKey: Membership.memberUntilKey)
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:], now: now))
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
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.usage", store: MemoryUsageLedgerStore())
        let now = testNow
        XCTAssertTrue(ledger.canStartCapture(isMember: false, now: now))
        XCTAssertEqual(ledger.used, 0)
        ledger.recordSuccess(captureID: "capture-1", now: now)
        XCTAssertEqual(ledger.used, 1)
        XCTAssertEqual(ledger.pending.count, 1)
        ledger.reconcile(serverDay: LocalUsageLedger.serverDay(for: now), serverUsed: 1,
                         acknowledgedCaptureIDs: ["capture-1"])
        XCTAssertEqual(ledger.used, 1)
        XCTAssertTrue(ledger.pending.isEmpty)
    }

    func testLocalLedgerBlocksBeforeSixthCapture() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.limit", store: MemoryUsageLedgerStore())
        let now = testNow
        for index in 0..<5 { ledger.recordSuccess(captureID: "capture-\(index)", now: now) }
        XCTAssertFalse(ledger.canStartCapture(isMember: false, now: now))
        XCTAssertTrue(ledger.canStartCapture(isMember: true, now: now))
    }

    func testLocalLedgerNamespacesStayIndependentAndPendingSurvivesMidnight() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let beforeMidnight = ISO8601DateFormatter().date(from: "2026-11-24T15:59:59Z")!
        let afterMidnight = ISO8601DateFormatter().date(from: "2026-11-24T16:00:00Z")!
        let first = LocalUsageLedger(defaults: defaults, namespace: "test.first", store: MemoryUsageLedgerStore(), now: beforeMidnight)
        let second = LocalUsageLedger(defaults: defaults, namespace: "test.second", store: MemoryUsageLedgerStore(), now: beforeMidnight)
        first.recordSuccess(captureID: "capture-1", now: beforeMidnight)
        XCTAssertEqual(first.used, 1)
        XCTAssertEqual(second.used, 0)
        XCTAssertEqual(first.pending.count, 1)
        XCTAssertEqual(first.canStartCapture(isMember: false, now: afterMidnight), true)
        XCTAssertEqual(first.used, 0)
        XCTAssertEqual(first.pending.map(\.captureID), ["capture-1"])
    }

    func testLocalLedgerKeepsTheMaximumSeenDayWhenTheClockMovesBack() {
        let store = MemoryUsageLedgerStore()
        let afterMidnight = ISO8601DateFormatter().date(from: "2026-11-24T16:00:00Z")!
        let beforeMidnight = ISO8601DateFormatter().date(from: "2026-11-24T15:59:59Z")!
        let ledger = LocalUsageLedger(namespace: "test.clock", store: store, now: afterMidnight)
        for index in 0..<5 { ledger.recordSuccess(captureID: "clock-\(index)", now: afterMidnight) }
        XCTAssertFalse(ledger.canStartCapture(isMember: false, now: beforeMidnight))
        XCTAssertEqual(ledger.serverDay, "2026-11-25")
        XCTAssertEqual(ledger.used, 5)
    }

    func testLocalUsageStateDoesNotUseUserDefaultsForPlaintextCounters() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.keychain", store: MemoryUsageLedgerStore(), now: testNow)
        ledger.recordSuccess(captureID: "private-counter", now: testNow)
        XCTAssertNil(defaults.object(forKey: "test.keychain.used"))
        XCTAssertNil(defaults.object(forKey: "test.keychain.pending"))
    }

    func testLocalLedgerDoesNotCarryPendingCapturesToAnotherAccount() {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.owner", store: MemoryUsageLedgerStore(), now: testNow)
        ledger.bind(accountID: "acct-a", serverDay: "2026-11-25", serverUsed: 0)
        ledger.recordSuccess(captureID: "private-a", now: testNow)
        XCTAssertEqual(ledger.pending.map(\.captureID), ["private-a"])
        ledger.bind(accountID: "acct-b", serverDay: "2026-11-25", serverUsed: 2)
        XCTAssertEqual(ledger.ownerID, "acct-b")
        XCTAssertTrue(ledger.pending.isEmpty)
        XCTAssertEqual(ledger.used, 2)
    }

    func testLocalLedgerUsesShanghaiDayAt0430() {
        let now = accountTestDate("2026-11-27T04:30:00+08:00")
        let ledger = LocalUsageLedger(namespace: "test.early-morning", store: MemoryUsageLedgerStore(), now: now)

        XCTAssertEqual(LocalUsageLedger.serverDay(for: now), "2026-11-27")
        XCTAssertEqual(ledger.serverDay, "2026-11-27")
        ledger.recordSuccess(captureID: "early-morning-capture", now: now)
        XCTAssertEqual(ledger.used, 1)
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
        XCTAssertEqual(snapshot.platforms.desktop.plan, "free")
        XCTAssertNil(snapshot.platforms.desktop.memberUntil)
        XCTAssertNil(snapshot.platforms.desktop.source)
        XCTAssertNil(snapshot.platforms.desktop.willRenew)
        XCTAssertEqual(snapshot.platforms.ios, PlatformMembership(plan: "free", memberUntil: nil, source: nil, willRenew: nil))
        XCTAssertEqual(AccountStatusCopy.lines(for: snapshot, now: testNow).ios, L("手机版：普通", "iPhone: Standard"))
        let legacyMember = """
        {"account_id":"acct-test","email":"person@example.com","plan":"member","member_until":"2027-11-30T00:00:00.000Z","membership_verified_at":1700000000,"today_used":0,"server_day":"2026-11-25"}
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(AccountSnapshot.self, from: legacyMember)
        XCTAssertEqual(decoded.platforms.desktop.plan, "member")
        XCTAssertEqual(decoded.platforms.desktop.memberUntil, accountTestDate("2027-11-30T00:00:00Z"))
        XCTAssertNil(decoded.platforms.desktop.source)
        XCTAssertNil(decoded.platforms.desktop.willRenew)
        XCTAssertEqual(decoded.platforms.ios.plan, "free")
        XCTAssertEqual(seen?.value(forHTTPHeaderField: "Authorization"), "Bearer token")
    }

    func testAccountStatusShowsDesktopAndPhoneOnSeparateLines() {
        let until = accountTestDate("2027-11-30T00:00:00+08:00")
        let snapshot = AccountSnapshot(
            accountID: "acct", email: "person@example.com", plan: "member",
            memberUntil: until, membershipVerifiedAt: testNow,
            todayUsed: 0, todayLimit: nil, todayRemaining: nil, serverDay: "2026-11-30",
            platforms: AccountPlatforms(
                desktop: PlatformMembership(plan: "member", memberUntil: until, source: "paddle", willRenew: true),
                ios: PlatformMembership(plan: "free", memberUntil: nil, source: nil, willRenew: nil)))
        let lines = AccountStatusCopy.lines(for: snapshot, now: testNow)
        XCTAssertEqual(lines.desktop, L("电脑版：会员（到 2027-11-30）", "Mac: Member (until 2027-11-30)"))
        XCTAssertEqual(lines.ios, L("手机版：普通", "iPhone: Standard"))
    }

    func testDesktopOfflineGraceCopyUsesTheSameDecisionAsFeatureAccess() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        let verified = now.addingTimeInterval(-Membership.offlineGrace + 1)
        let grace = account(plan: "member", until: now.addingTimeInterval(-10), verified: verified)
        XCTAssertEqual(Membership.desktopAccess(grace, now: now), .offlineGrace)
        XCTAssertTrue(Membership.allowsSnapshot(grace, now: now))
        XCTAssertFalse(Membership.isActiveMember(grace, now: now))
        XCTAssertEqual(AccountStatusCopy.lines(for: grace, now: now).desktop,
                       L("电脑版：会员（离线核对中）", "Mac: Member (offline check)"))
        let boundary = verified.addingTimeInterval(Membership.offlineGrace)
        XCTAssertEqual(Membership.desktopAccess(grace, now: boundary), .free)
        XCTAssertFalse(Membership.allowsSnapshot(grace, now: boundary))
        XCTAssertEqual(AccountStatusCopy.lines(for: grace, now: boundary).desktop,
                       L("电脑版：免费 · 今天还剩 5 次", "Mac: Free · 5 left today"))
    }

    func testMenuFreeRemainingFollowsLocalLedgerAcrossShanghaiMidnight() {
        let evening = accountTestDate("2026-11-25T23:30:00+08:00")
        let morning = accountTestDate("2026-11-26T00:05:00+08:00")
        let ledger = LocalUsageLedger(namespace: "test.menu-midnight", store: MemoryUsageLedgerStore(), now: evening)
        for index in 0..<5 { ledger.recordSuccess(captureID: "night-\(index)", now: evening) }
        XCTAssertEqual(ledger.remaining, 0)
        XCTAssertEqual(ledger.freeCapturesRemaining(now: morning), 5)
        XCTAssertEqual(ledger.used, 5)
        XCTAssertEqual(ledger.serverDay, "2026-11-25")

        let snapshot = account(used: 5, remaining: 0)
        let rolled = AccountStatusCopy.lines(for: snapshot, now: morning, freeCapturesRemaining: ledger.freeCapturesRemaining(now: morning))
        XCTAssertEqual(rolled.desktop, L("电脑版：免费 · 今天还剩 5 次", "Mac: Free · 5 left today"))
        XCTAssertEqual(AccountStatusCopy.lines(for: snapshot, now: morning).desktop,
                       L("电脑版：免费 · 今天还剩 0 次", "Mac: Free · 0 left today"))

        ledger.recordSuccess(captureID: "morning-1", now: morning)
        XCTAssertEqual(ledger.serverDay, "2026-11-26")
        XCTAssertEqual(ledger.used, 1)
        XCTAssertEqual(ledger.freeCapturesRemaining(now: morning), 4)
        XCTAssertEqual(AccountStatusCopy.lines(for: snapshot, now: morning, freeCapturesRemaining: ledger.freeCapturesRemaining(now: morning)).desktop,
                       L("电脑版：免费 · 今天还剩 4 次", "Mac: Free · 4 left today"))

        let sameDay = LocalUsageLedger(namespace: "test.menu-same-day", store: MemoryUsageLedgerStore(), now: evening)
        sameDay.recordSuccess(captureID: "day-1", now: evening)
        sameDay.recordSuccess(captureID: "day-2", now: evening)
        let stale = account(used: 0, remaining: 5)
        XCTAssertEqual(AccountStatusCopy.lines(for: stale, now: evening, freeCapturesRemaining: sameDay.freeCapturesRemaining(now: evening)).desktop,
                       L("电脑版：免费 · 今天还剩 3 次", "Mac: Free · 3 left today"))
        XCTAssertEqual(sameDay.used, 2)
    }

    func testFreeDesktopStatusShowsCapturesRemainingToday() {
        let free = AccountSnapshot(
            accountID: "acct", email: "person@example.com", plan: "free",
            memberUntil: nil, membershipVerifiedAt: nil,
            todayUsed: 2, todayLimit: 5, todayRemaining: 3, serverDay: "2026-11-30",
            platforms: AccountPlatforms(
                desktop: PlatformMembership(plan: "free", memberUntil: nil, source: nil, willRenew: nil),
                ios: PlatformMembership(plan: "free", memberUntil: nil, source: nil, willRenew: nil)))
        let lines = AccountStatusCopy.lines(for: free, now: testNow)
        XCTAssertEqual(lines.desktop, L("电脑版：免费 · 今天还剩 3 次", "Mac: Free · 3 left today"))
        XCTAssertEqual(lines.ios, L("手机版：普通", "iPhone: Standard"))

        let inferred = AccountSnapshot(
            accountID: "acct", email: "person@example.com", plan: "free",
            memberUntil: nil, membershipVerifiedAt: nil,
            todayUsed: 1, todayLimit: 5, todayRemaining: nil, serverDay: "2026-11-30",
            platforms: free.platforms)
        XCTAssertEqual(AccountStatusCopy.lines(for: inferred, now: testNow).desktop,
                       L("电脑版：免费 · 今天还剩 4 次", "Mac: Free · 4 left today"))
    }

    func testPhoneMembershipDoesNotUnlockDesktopFeatures() {
        let future = testNow.addingTimeInterval(30 * 24 * 60 * 60)
        let trap = AccountSnapshot(
            accountID: "acct", email: "person@example.com", plan: "member",
            memberUntil: future, membershipVerifiedAt: testNow,
            todayUsed: 0, todayLimit: nil, todayRemaining: nil, serverDay: "2026-11-25",
            platforms: AccountPlatforms(
                desktop: PlatformMembership(plan: "free", memberUntil: nil, source: nil, willRenew: nil),
                ios: PlatformMembership(plan: "member", memberUntil: future, source: "apple", willRenew: true)))
        XCTAssertFalse(Membership.allows(.cropSection, account: trap, environment: [:], now: testNow))
        XCTAssertFalse(Membership.isActiveMember(trap, now: testNow))
        XCTAssertFalse(Membership.allowsSnapshot(trap, now: testNow))
        XCTAssertFalse(trap.isMember)
        let lines = AccountStatusCopy.lines(for: trap, now: testNow)
        XCTAssertEqual(lines.desktop, L("电脑版：免费 · 今天还剩 5 次", "Mac: Free · 5 left today"))
        XCTAssertEqual(lines.ios, L("手机版：会员", "iPhone: Member"))
    }

    @MainActor
    func testRefreshDoesNotTurnUnverifiedMemberIntoAValidMembership() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MemorySessionStore()
        let session = AccountSession(token: "token", expiresAt: testNow.addingTimeInterval(3600), account: account())
        store.save(session)
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.refresh", store: MemoryUsageLedgerStore(), now: testNow)
        let api = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            let payload = """
            {"account_id":"acct-test","email":"person@example.com","plan":"member","member_until":null,"membership_verified_at":null,"today_used":0,"today_limit":null,"today_remaining":null,"server_day":"2026-11-25"}
            """.data(using: .utf8)!
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let manager = AccountManager(store: store, api: api, ledger: ledger, defaults: defaults, clock: { self.testNow })
        manager.load()
        try await manager.refresh()
        XCTAssertFalse(Membership.allowsSnapshot(manager.account))
        XCTAssertFalse(Membership.allows(.cropSection, defaults: defaults, environment: [:]))
    }

    @MainActor
    func testCapturePermissionChecksTheServerBeforeTrustingLocalQuota() async throws {
        let suite = "AccountTests.preflight.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MemorySessionStore()
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.preflight", store: MemoryUsageLedgerStore(), now: testNow)
        let session = AccountSession(token: "token", expiresAt: testNow.addingTimeInterval(3600), account: account(used: 0, remaining: 5))
        var paths: [String] = []
        let api = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            paths.append(request.url?.path ?? "")
            let payload = """
            {"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":5,"today_limit":5,"today_remaining":0,"server_day":"2026-11-25"}
            """.data(using: .utf8)!
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let manager = AccountManager(store: store, api: api, ledger: ledger, defaults: defaults, clock: { self.testNow })
        await manager.login(session)
        if case .dailyLimit = await manager.canStartCapture() {
            // expected
        } else {
            XCTFail("server usage must win over the stale local quota")
        }
        XCTAssertTrue(paths.contains("/me"))
    }

    @MainActor
    func testOfflineCaptureQueuesAndRefreshReportsItBeforeApplyingServerUsage() async throws {
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MemorySessionStore()
        let session = AccountSession(token: "token", expiresAt: testNow.addingTimeInterval(3600), account: account())
        store.save(session)
        let ledger = LocalUsageLedger(defaults: defaults, namespace: "test.offline", store: MemoryUsageLedgerStore(), now: testNow)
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
                {"me":{"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":0,"today_limit":5,"today_remaining":5,"server_day":"2026-11-25"},"acknowledged_capture_ids":["offline-capture"]}
                """.data(using: .utf8)!
            }
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let manager = AccountManager(store: store, api: api, ledger: ledger, defaults: defaults, clock: { self.testNow })
        manager.load()
        await manager.recordSuccessfulCapture("offline-capture")
        XCTAssertEqual(ledger.used, 1)
        XCTAssertEqual(ledger.pending.map(\.captureID), ["offline-capture"])
        XCTAssertEqual(manager.account?.todayUsed, 1)
        try await manager.refresh()
        XCTAssertTrue(paths.contains("/usage/reconcile"))
        XCTAssertTrue(ledger.pending.isEmpty)
        XCTAssertEqual(ledger.used, 1)
    }

    @MainActor
    func testConsumeAcknowledgesOnlyItsCaptureAndLeavesOtherPendingEvents() async throws {
        let store = MemorySessionStore()
        let queue = MemoryPendingLogoutStore()
        let ledgerStore = MemoryUsageLedgerStore()
        let ledger = LocalUsageLedger(namespace: "test.consume-ack", store: ledgerStore, now: testNow)
        let session = AccountSession(token: "token", expiresAt: testNow.addingTimeInterval(3600), account: account())
        var paths: [String] = []
        let api = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            paths.append(request.url?.path ?? "")
            if request.url?.path == "/usage/reconcile" { throw URLError(.notConnectedToInternet) }
            let payload = """
            {"me":{"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":1,"today_limit":5,"today_remaining":4,"server_day":"2026-11-25"},"acknowledged_capture_ids":["one"]}
            """.data(using: .utf8)!
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let suite = "AccountTests.consume.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let manager = AccountManager(store: store, api: api, ledger: ledger, defaults: defaults, logoutQueue: queue, clock: { self.testNow })
        await manager.login(session)
        ledger.recordSuccess(captureID: "one", now: testNow)
        ledger.recordSuccess(captureID: "two", now: testNow)
        await manager.recordSuccessfulCapture("one")
        XCTAssertTrue(paths.contains("/usage/reconcile"))
        XCTAssertEqual(ledger.pending.map(\.captureID), ["two"])
    }

    @MainActor
    func testLogoutQueuesAFailedNetworkRevocationAndFlushesItOnNextLogin() async throws {
        let suite = "AccountTests.logout.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = MemorySessionStore()
        let queue = MemoryPendingLogoutStore()
        let ledger = LocalUsageLedger(namespace: "test.logout", store: MemoryUsageLedgerStore(), now: testNow)
        let session = AccountSession(token: "logout-token", expiresAt: testNow.addingTimeInterval(3600), account: account())
        let failingAPI = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { _ in throw URLError(.notConnectedToInternet) }
        let manager = AccountManager(store: store, api: failingAPI, ledger: ledger, defaults: defaults, logoutQueue: queue, clock: { self.testNow })
        await manager.login(session)
        await manager.logout()
        XCTAssertNil(manager.session)
        XCTAssertEqual(queue.tokens, ["logout-token"])

        let successAPI = AccountAPI(baseURL: URL(string: "https://api.example.invalid")!) { request in
            if request.url?.path == "/auth/logout" {
                return (Data("{}".utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
            let payload = """
            {"me":{"account_id":"acct-test","email":"person@example.com","plan":"free","member_until":null,"membership_verified_at":null,"today_used":0,"today_limit":5,"today_remaining":5,"server_day":"2026-11-25"}}
            """.data(using: .utf8)!
            return (payload, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        let second = AccountManager(store: MemorySessionStore(), api: successAPI,
                                    ledger: LocalUsageLedger(defaults: defaults, namespace: "test.logout-second", store: MemoryUsageLedgerStore(), now: testNow),
                                    defaults: defaults,
                                    logoutQueue: queue, clock: { self.testNow })
        await second.login(session)
        XCTAssertTrue(queue.tokens.isEmpty)
    }
}
