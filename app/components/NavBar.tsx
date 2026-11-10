import { Link } from "react-router";
import { Boxes, Menu } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "~/components/ui/sheet";
import { DarkMode } from "~/components/DarkMode";
import { siteConfig } from "~/lib/site-config";

type NavBarProps = {
  userId: string | null;
  role?: "subscriber" | "merchant" | null;
};

const baseLinks = [
  { to: "/home", label: "My subscription" },
  { to: "/pricing", label: "Plans" },
  { to: "/profile", label: "Profile" },
];

const linkClass =
  "font-medium text-muted-foreground hover:text-foreground focus:outline-none focus:text-foreground";

export function NavBar({ userId, role }: NavBarProps) {
  const navLinks =
    role === "merchant"
      ? [...baseLinks, { to: "/merchant", label: "Merchant dashboard" }]
      : baseLinks;
  return (
    <header className="flex flex-wrap sm:justify-start sm:flex-nowrap w-full bg-background text-sm py-4 border-b border-border">
      <nav className="max-w-[85rem] w-full mx-auto px-4 sm:px-10 flex items-center justify-between">
        {/* Logo */}
        <Link
          to="/"
          className="flex-none flex items-center gap-3 text-xl font-bold tracking-tight text-foreground focus:outline-none focus:opacity-80"
        >
          <span className="grid size-9 place-items-center rounded-[10px] bg-accent text-primary">
            <Boxes className="size-5" />
          </span>
          {siteConfig.name}
        </Link>

        {/* Desktop nav links (hidden on mobile) */}
        {userId && (
          <div className="hidden sm:flex items-center gap-5">
            {navLinks.map((link) => (
              <Link key={link.to} to={link.to} className={linkClass}>
                {link.label}
              </Link>
            ))}
          </div>
        )}

        {/* Right side: mobile menu trigger, auth button, dark mode */}
        <div className="flex items-center gap-x-2">
          {/* Mobile hamburger — only shows on small screens when logged in */}
          {userId && (
            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline" size="icon" className="sm:hidden">
                  <Menu className="size-4" />
                  <span className="sr-only">Toggle navigation</span>
                </Button>
              </SheetTrigger>
              <SheetContent side="left">
                <SheetHeader>
                  <SheetTitle>{siteConfig.name}</SheetTitle>
                </SheetHeader>
                <nav className="flex flex-col gap-4 px-4 pt-4">
                  {navLinks.map((link) => (
                    <Link key={link.to} to={link.to} className={linkClass}>
                      {link.label}
                    </Link>
                  ))}
                </nav>
              </SheetContent>
            </Sheet>
          )}

          {userId ? (
            <form action="/logout" method="post">
              <Button type="submit" variant="outline">
                Logout
              </Button>
            </form>
          ) : (
            <Link to="/login">
              <Button type="submit" variant="outline">
                Login
              </Button>
            </Link>
          )}
          <DarkMode />
        </div>
      </nav>
    </header>
  );
}
