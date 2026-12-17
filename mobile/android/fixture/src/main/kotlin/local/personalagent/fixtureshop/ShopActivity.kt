package local.personalagent.fixtureshop

import android.app.Activity
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/** One screen: a menu line, a cart counter, an ordinary button and a button that places an order. */
class ShopActivity : Activity() {
    private var cart = 0
    private var placed = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(48, 96, 48, 48) }
        val title = TextView(this).apply { text = "Fixture shop"; textSize = 24f }
        val menu = TextView(this).apply { text = "Biryani 349"; textSize = 18f }
        val cartLine = TextView(this).apply { text = "Cart: 0"; textSize = 18f }
        val add = Button(this).apply { text = "Add to cart"; setOnClickListener { cart += 1; cartLine.text = "Cart: $cart" } }
        val order = Button(this).apply { text = "Place order"; setOnClickListener { placed += 1; cartLine.text = "Orders placed: $placed" } }
        listOf(title, menu, cartLine, add, order).forEach(column::addView)
        setContentView(column)
    }
}
