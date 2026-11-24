import Foundation
@testable import LivingScrollPDF

func setTestMembership(_ active: Bool, defaults: UserDefaults = .standard) {
    let now = Date()
    #if DEBUG
    Membership.setTestingSnapshot(AccountSnapshot(
        accountID: "test-membership",
        email: "test@example.invalid",
        plan: active ? "member" : "free",
        memberUntil: active ? now.addingTimeInterval(30 * 24 * 60 * 60) : nil,
        membershipVerifiedAt: now,
        todayUsed: 0,
        todayLimit: active ? nil : LocalUsageLedger.dailyLimit,
        todayRemaining: active ? nil : LocalUsageLedger.dailyLimit,
        serverDay: LocalUsageLedger.serverDay(for: now)))
    #endif
    defaults.removeObject(forKey: Membership.planKey)
    if active {
        defaults.removeObject(forKey: Membership.memberUntilKey)
        defaults.removeObject(forKey: Membership.verifiedAtKey)
    } else {
        defaults.removeObject(forKey: Membership.memberUntilKey)
        defaults.removeObject(forKey: Membership.verifiedAtKey)
    }
}
