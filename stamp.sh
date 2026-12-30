#!/bin/sh
# Run before each push: tags every script and stylesheet link with a new version
# so browsers load the latest files instead of an old saved copy.
v=$(date +%Y%m%d%H%M%S)
sed -i -E "s#(assets/[a-z-]+\.(js|css))(\?v=[0-9]+)?#\1?v=$v#g" index.html staff.html staff-new.html
sed -i -E "s#(from \"\./[a-z-]+\.js)(\?v=[0-9]+)?\"#\1?v=$v\"#g" assets/*.js
echo "stamped $v"
# Customer link with "consignment" in it: wheelhousecards.github.io/consignment serves the same portal.
mkdir -p consignment
sed 's#<head>#<head>\n<base href="/">#' index.html > consignment/index.html
# Staff link: wheelhousecards.github.io/consignment/staff serves the staff app (tabbed layout, live since Dec 30, 2026).
mkdir -p consignment/staff
sed 's#<head>#<head>\n<base href="/">#' staff-new.html | sed 's#<title>Wheelhouse Consignment Staff (new)</title>#<title>Wheelhouse Consignment Staff</title>#' > consignment/staff/index.html
# The old one-page layout, kept for now: wheelhousecards.github.io/consignment/staff-old
mkdir -p consignment/staff-old
sed 's#<head>#<head>\n<base href="/">#' staff.html > consignment/staff-old/index.html
# Same tabbed layout at its earlier address (the scheduled morning check uses it): wheelhousecards.github.io/consignment/staff-new
mkdir -p consignment/staff-new
sed 's#<head>#<head>\n<base href="/">#' staff-new.html > consignment/staff-new/index.html
