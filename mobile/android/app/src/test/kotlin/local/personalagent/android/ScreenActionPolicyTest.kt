package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenActionPolicyTest {
    private val policy = ScreenActionPolicy(ScreenReadPolicy(setOf("in.swiggy.android", "com.sbi.yono")), moneyPackages = setOf("com.sbi.yono"))

    @Test fun `routine steps in an attached app run without asking`() {
        for (action in listOf(ScreenAction.Click("Biryani"), ScreenAction.Click("Search"), ScreenAction.Type("chicken biryani", false), ScreenAction.Scroll, ScreenAction.Back)) {
            assertEquals(action.toString(), ActionDecision.Allow, policy.decide("in.swiggy.android", action))
        }
    }

    @Test fun `an app the owner did not attach, this app and system screens are denied`() {
        for (pkg in listOf("com.zomato.android", "local.personalagent.android", "com.android.settings", "com.android.systemui")) {
            assertTrue(pkg, policy.decide(pkg, ScreenAction.Click("Search")) is ActionDecision.Deny)
        }
    }

    @Test fun `steps that spend money, send, post or delete wait for the owner`() {
        for (label in listOf("Place order", "Pay now", "PAY ₹349", "Buy now", "Send", "Transfer", "Delete account", "Confirm payment", "Post", "Submit", "Book now")) {
            assertTrue(label, policy.decide("in.swiggy.android", ScreenAction.Click(label)) is ActionDecision.Confirm)
        }
        assertEquals(ActionDecision.Allow, policy.decide("in.swiggy.android", ScreenAction.Click("Add to cart")))
    }

    @Test fun `every tap inside a money app asks and typing into a password field is denied`() {
        assertTrue(policy.decide("com.sbi.yono", ScreenAction.Click("Accounts")) is ActionDecision.Confirm)
        assertTrue(policy.decide("in.swiggy.android", ScreenAction.Type("1234", true)) is ActionDecision.Deny)
    }
}
