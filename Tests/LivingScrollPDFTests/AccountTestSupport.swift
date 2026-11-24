import Foundation
@testable import LivingScrollPDF

func setTestMembership(_ active: Bool, defaults: UserDefaults = .standard) {
    defaults.set(active ? "member" : "free", forKey: Membership.planKey)
    if active {
        defaults.set(Date().addingTimeInterval(30 * 24 * 60 * 60).timeIntervalSince1970, forKey: Membership.memberUntilKey)
        defaults.set(Date().timeIntervalSince1970, forKey: Membership.verifiedAtKey)
    } else {
        defaults.removeObject(forKey: Membership.memberUntilKey)
        defaults.removeObject(forKey: Membership.verifiedAtKey)
    }
}
