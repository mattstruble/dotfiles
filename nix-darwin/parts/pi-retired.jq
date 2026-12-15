# Drops the retired specs ($retired, an array) from .packages; entries are strings or {source}.
if (.packages | type) == "array"
then .packages |= map(select((if type == "object" then .source else . end) as $s | $retired | index($s) | not))
else . end
